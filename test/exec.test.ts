import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseSync } from "vite";
import { afterEach, expect, test, vi } from "vitest";
import {
  type ExecHost,
  type ExecOptions,
  exec,
  execText,
  hostRuntimeAllowAll,
  hostRuntimeIdentity,
  hostRuntimeVersion,
  runOwned,
  type StopHost,
  sanitizeChildToolEnv,
} from "../src/exec.ts";
import { nodeHost } from "./support/execHost.ts";
import { isUnderStryker, scaledTimingBudgetMs } from "./support/timingBudget.ts";

type FakeCall = { program: string; options: Record<string, unknown> };
type FakeChildSpec = {
  stdout?: string | Uint8Array;
  stderr?: string | Uint8Array;
  stdoutChunks?: Uint8Array[];
  stderrChunks?: Uint8Array[];
  code?: number;
  signal?: string | null;
  pid?: number;
  afterMs?: number;
};
type FakeHost = {
  host: ExecHost;
  calls: FakeCall[];
  kills: { pid: number; signal: string }[];
  childKills: string[];
};

function stream(text: string | Uint8Array, chunks?: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (chunks) {
        for (const chunk of chunks) controller.enqueue(chunk);
      } else if (text) {
        controller.enqueue(typeof text === "string" ? new TextEncoder().encode(text) : text);
      }
      controller.close();
    },
  });
}

function fakeHost(factory: (call: FakeCall) => FakeChildSpec, options: { killError?: unknown } = {}): FakeHost {
  const calls: FakeCall[] = [];
  const kills: { pid: number; signal: string }[] = [];
  const childKills: string[] = [];

  class FakeCommand {
    private readonly call: FakeCall;

    constructor(program: string, commandOptions: Record<string, unknown>) {
      this.call = { program, options: commandOptions };
      calls.push(this.call);
    }

    spawn() {
      const spec = factory(this.call);
      let settle: (value: { code: number; signal: string | null }) => void = () => {};
      const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
        settle = resolve;
      });
      if (spec.afterMs === undefined) {
        settle({ code: spec.code ?? 0, signal: spec.signal ?? null });
      } else {
        setTimeout(() => settle({ code: spec.code ?? 0, signal: spec.signal ?? null }), spec.afterMs);
      }
      return {
        pid: spec.pid ?? 123,
        stdout: stream(spec.stdout ?? "", spec.stdoutChunks),
        stderr: stream(spec.stderr ?? "", spec.stderrChunks),
        status,
        kill(signal: string) {
          childKills.push(signal);
          settle({ code: spec.code ?? 0, signal: spec.signal ?? signal });
        },
      };
    }
  }

  return {
    host: {
      Command: FakeCommand as unknown as ExecHost["Command"],
      kill(pid: number, signal: string) {
        if (options.killError) throw options.killError;
        kills.push({ pid, signal });
      },
      cwd: () => "/fake/cwd",
    },
    calls,
    kills,
    childKills,
  };
}

test("an argv, cwd and child environment are explicit and no shell is used", async () => {
  const fake = fakeHost(() => ({ stdout: "ok\n" }));
  const result = await exec(
    ["pnpm", "exec", "tsrs", "--noEmit"],
    { cwd: "/repo", env: { PATH: "/bin", TSRS_FAST: undefined } },
    fake.host,
  );
  expect(result).toMatchObject({ status: 0, signal: null, stdout: "ok\n", stderr: "" });
  expect(fake.calls).toHaveLength(1);
  expect(fake.calls[0].program).toBe("pnpm");
  expect(fake.calls[0].options).toMatchObject({
    args: ["exec", "tsrs", "--noEmit"],
    cwd: "/repo",
    env: { PATH: "/bin" },
    clearEnv: true,
    stdin: "null",
    stdout: "piped",
    stderr: "piped",
    detached: false,
  });
  expect(fake.calls[0].options).not.toHaveProperty("shell");
  expect(fake.calls[0].options.env).toStrictEqual({ PATH: "/bin" });
  expect(Object.hasOwn(fake.calls[0].options.env as Record<string, unknown>, "TSRS_FAST")).toBe(false);
});

test("without an explicit environment the child inherits and nothing is cleared", async () => {
  const fake = fakeHost(() => ({ stdout: "ok\n" }));
  await exec(["pnpm", "--version"], {}, fake.host);
  expect(fake.calls[0].options).toMatchObject({ clearEnv: false });
  expect(fake.calls[0].options.env).toBeUndefined();
  expect(fake.calls[0].options.cwd).toBeUndefined();
});

test("a shell option and an empty argv are refused", async () => {
  const fake = fakeHost(() => ({}));
  await expect(exec(["pnpm"], { shell: true }, fake.host)).rejects.toThrow("a shell spawn is refused");
  await expect(exec([], {}, fake.host)).rejects.toThrow("non-empty argv");
  await expect(exec(["pnpm", ""], {}, fake.host)).rejects.toThrow("non-empty argv");
  expect(fake.calls).toHaveLength(0);
});

test("a missing executable is ENOENT, not a thrown host error", async () => {
  for (const thrown of [
    Object.assign(new Error("not found"), { name: "NotFound" }),
    Object.assign(new Error("enoent"), { code: "ENOENT" }),
  ]) {
    const host: ExecHost = {
      Command: class {
        constructor() {
          throw thrown;
        }
      } as unknown as ExecHost["Command"],
      kill() {},
      cwd: () => "/fake",
    };
    await expect(exec(["absent"], {}, host)).resolves.toMatchObject({
      status: null,
      error: { code: "ENOENT" },
    });
  }
});

test("output is bounded per stream and the child is killed", async () => {
  const exact = fakeHost(() => ({ stdout: "x".repeat(8) }));
  await expect(exec(["tool"], { maxBytes: 8 }, exact.host)).resolves.toMatchObject({
    status: 0,
    stdout: "x".repeat(8),
  });
  expect(exact.childKills).toEqual([]);
  const fake = fakeHost(() => ({ stdout: "x".repeat(64), stderr: "y".repeat(64), signal: "SIGTERM" }));
  const result = await exec(["tool"], { maxBytes: 8 }, fake.host);
  expect(result.error).toMatchObject({ code: "ENOBUFS" });
  expect(fake.childKills).toEqual(["SIGTERM"]);
});

test("a timeout kills the child and reports ETIMEDOUT", async () => {
  const fake = fakeHost(() => ({ afterMs: 20 }));
  const result = await exec(["slow"], { timeoutMs: 5 }, fake.host);
  expect(result).toMatchObject({ status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } });
  expect(fake.childKills).toEqual(["SIGTERM"]);
});

test("execText returns stdout only on a zero exit", async () => {
  const ok = fakeHost(() => ({ stdout: "value\n" }));
  await expect(execText(["git", "rev-parse", "HEAD"], {}, ok.host)).resolves.toBe("value\n");
  const bad = fakeHost(() => ({ code: 2, stderr: "no\n" }));
  await expect(execText(["git", "show"], {}, bad.host)).rejects.toThrow("command failed (2)");
});

test("runOwned kills the whole process group and tolerates ESRCH", async () => {
  const owned = fakeHost(() => ({ afterMs: 20, pid: 456 }));
  await runOwned(["deno", "run"], { timeoutMs: 5 }, owned.host);
  expect(owned.calls[0].options.detached).toBe(true);
  expect(owned.childKills).toEqual(["SIGKILL"]);
  expect(owned.kills).toContainEqual({ pid: -456, signal: "SIGKILL" });
  const custom = fakeHost(() => ({ afterMs: 20, pid: 457 }));
  await runOwned(["deno", "run"], { timeoutMs: 5, killSignal: "SIGTERM" }, custom.host);
  expect(custom.childKills).toEqual(["SIGTERM"]);
  const gone = fakeHost(() => ({ pid: 789 }), {
    killError: Object.assign(new Error("already gone"), { code: "ESRCH" }),
  });
  await expect(runOwned(["deno", "run"], {}, gone.host)).resolves.toMatchObject({ status: 0 });
  const missing = fakeHost(() => ({ pid: 791 }), {
    killError: Object.assign(new Error("missing"), { name: "NotFound" }),
  });
  await expect(runOwned(["deno", "run"], {}, missing.host)).resolves.toMatchObject({ status: 0 });
});

test("concurrent calls keep their own streams and environments", async () => {
  const fake = fakeHost((call) => ({ stdout: `${String(call.program)}\n` }));
  const [left, right] = await Promise.all([
    exec(["left"], { env: { SIDE: "left" } }, fake.host),
    exec(["right"], { env: { SIDE: "right" } }, fake.host),
  ]);
  expect(left.stdout).toBe("left\n");
  expect(right.stdout).toBe("right\n");
  expect(fake.calls.map((call) => call.options.env)).toEqual([{ SIDE: "left" }, { SIDE: "right" }]);
});

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.isFile() && entry.name.endsWith(".ts") ? [path] : [];
  });
}

const RUNTIME_HOOK_TEMPLATE_ALLOWANCE = "templates/runtime.ts";
const NPM_LAUNCHER_TEMPLATE_ALLOWANCE = "templates/npmLauncher.ts";
const STRING_LITERAL = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/gu;
const FORBIDDEN_LAUNCHER_REFS = new Set([
  "Deno",
  "globalThis",
  "global",
  "self",
  "window",
  "Reflect",
  "eval",
  "Function",
  "process",
  "module",
  "require",
  "createRequire",
  "getBuiltinModule",
]);
const SHELL_SPAWN_LITERAL =
  /\b(?:Deno\.(?:Command|run|spawn)|spawn|spawnSync|exec|execSync|execFile|execFileSync)\([^)]*["'`](?:[^"'`]*\/)?(?:sh|bash|zsh|dash|ksh|cmd)(?:\.exe)?["'`]/u;
const DENO_SPAWN_LITERAL =
  /\bDeno\s*(?:!\s*)*(?:(?:\?\.|\.)\s*(?:Command|run|spawn)\b|(?:\?\.\s*)?\[\s*(["'`])(?:Command|run|spawn)\1\s*\])/u;
const BLANKET_GRANT_LITERAL = /(?:--allow-all\b|(?<![\w-])-A(?![\w-]))/u;
const FLAG_DECL_LITERAL = /\[\s*["'](?:--allow-all|-A)["']\s*\]|[:=]\s*["'](?:--allow-all|-A)["']\s*[,;}]/u;
const MAX_STATIC_CANDIDATES = 64;
const STATIC_CANDIDATE_OVERFLOW = "__STATIC_CANDIDATE_OVERFLOW__";

type AstRecord = Record<string, unknown>;

type LauncherAstState = {
  name: string;
  findings: string[];
  blankRanges: [number, number][];
  exemptIds: Set<AstRecord>;
};

const WRAPPER_EXPR_TYPES = new Set([
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
  "TSInstantiationExpression",
  "ChainExpression",
]);

function mergeCandidates(first: readonly string[], second: readonly string[]): string[] {
  if (first.includes(STATIC_CANDIDATE_OVERFLOW) || second.includes(STATIC_CANDIDATE_OVERFLOW)) {
    return [STATIC_CANDIDATE_OVERFLOW];
  }
  const merged = [...new Set([...first, ...second])];
  return merged.length > MAX_STATIC_CANDIDATES ? [STATIC_CANDIDATE_OVERFLOW] : merged;
}

function combineCandidates(left: readonly string[], right: readonly string[]): string[] {
  if (left.includes(STATIC_CANDIDATE_OVERFLOW) || right.includes(STATIC_CANDIDATE_OVERFLOW)) {
    return [STATIC_CANDIDATE_OVERFLOW];
  }
  const out = new Set<string>();
  for (const prefix of left) {
    for (const suffix of right) {
      out.add(prefix + suffix);
      if (out.size > MAX_STATIC_CANDIDATES) return [STATIC_CANDIDATE_OVERFLOW];
    }
  }
  return [...out];
}

function decodeTemplateTypeTexts(target: AstRecord): string[] {
  const quasis = (target.quasis as AstRecord[] | undefined) ?? [];
  const types = (target.types as AstRecord[] | undefined) ?? [];
  const quasiText = (q: AstRecord | undefined): string =>
    String((q?.value as AstRecord | undefined)?.cooked ?? (q?.value as AstRecord | undefined)?.raw ?? "");
  let acc = [quasiText(quasis[0])];
  for (let i = 0; i < types.length; i += 1) {
    const slot = decodeStaticTexts(types[i]);
    acc = combineCandidates(acc, slot.length > 0 ? slot : [""]);
    acc = combineCandidates(acc, [quasiText(quasis[i + 1])]);
  }
  return acc;
}

function decodeCompositeTexts(target: AstRecord): string[] | undefined {
  if (target.type === "BinaryExpression" && target.operator === "+") {
    return combineCandidates(decodeStaticTexts(target.left), decodeStaticTexts(target.right));
  }
  if (target.type === "SequenceExpression") {
    return decodeStaticTexts(((target.expressions as AstRecord[] | undefined) ?? []).at(-1));
  }
  if (target.type === "ConditionalExpression") {
    return mergeCandidates(decodeStaticTexts(target.consequent), decodeStaticTexts(target.alternate));
  }
  if (target.type === "LogicalExpression") {
    return mergeCandidates(decodeStaticTexts(target.left), decodeStaticTexts(target.right));
  }
  if (target.type === "AssignmentExpression") return decodeStaticTexts(target.right);
  if (target.type === "AwaitExpression") return decodeStaticTexts(target.argument);
  return undefined;
}

function unwrapAstRecord(rawNode: unknown): AstRecord | undefined {
  let target = rawNode as AstRecord | undefined;
  while (target && typeof target.type === "string" && WRAPPER_EXPR_TYPES.has(target.type)) {
    target = target.expression as AstRecord | undefined;
  }
  return target && typeof target.type === "string" ? target : undefined;
}

function decodeStaticTexts(rawNode: unknown): string[] {
  const target = unwrapAstRecord(rawNode);
  if (!target) return [];
  if (target.type === "Literal" && typeof target.value === "string") return [target.value];
  if (target.type === "TSLiteralType") return decodeStaticTexts(target.literal);
  if (target.type === "TSUnionType") {
    return ((target.types as AstRecord[] | undefined) ?? []).reduce<string[]>(
      (acc, item) => mergeCandidates(acc, decodeStaticTexts(item)),
      [],
    );
  }
  if (target.type === "TSTemplateLiteralType") return decodeTemplateTypeTexts(target);
  if (target.type === "TemplateLiteral" && Array.isArray(target.expressions) && target.expressions.length === 0) {
    const quasi = (target.quasis as AstRecord[] | undefined)?.[0];
    const val = (quasi?.value as AstRecord | undefined)?.cooked ?? (quasi?.value as AstRecord | undefined)?.raw;
    return typeof val === "string" ? [val] : [];
  }
  return decodeCompositeTexts(target) ?? [];
}

function inspectLauncherImport(node: AstRecord, state: LauncherAstState): void {
  const sourceVal = (node.source as AstRecord | undefined)?.value;
  if (node.importKind === "type" || typeof sourceVal !== "string" || !/^\.\.?\//u.test(sourceVal)) {
    state.findings.push(`${state.name} imports non-relative or type module`);
  }
  for (const rawSpec of (node.specifiers as AstRecord[] | undefined) ?? []) {
    if (rawSpec.type !== "ImportSpecifier") continue;
    const imported = rawSpec.imported as AstRecord | undefined;
    const importedName =
      imported?.type === "Identifier"
        ? String(imported.name)
        : typeof imported?.value === "string"
          ? imported.value
          : "";
    if (FORBIDDEN_LAUNCHER_REFS.has(importedName)) {
      state.findings.push(`${state.name} imports forbidden symbol ${importedName}`);
    } else if (imported?.type === "Identifier") {
      state.exemptIds.add(imported);
    }
  }
}

function reportForbiddenStaticTexts(rawExpr: unknown, label: string, state: LauncherAstState): void {
  for (const text of decodeStaticTexts(rawExpr)) {
    if (text === STATIC_CANDIDATE_OVERFLOW || FORBIDDEN_LAUNCHER_REFS.has(text)) {
      state.findings.push(`${state.name} ${label} ${text}`);
    }
  }
}

function exemptObjectExpressionKeys(properties: readonly AstRecord[], state: LauncherAstState): void {
  for (const prop of properties) {
    const key = prop.key as AstRecord | undefined;
    if (prop.type === "Property" && !prop.computed && !prop.shorthand && key?.type === "Identifier") {
      state.exemptIds.add(key);
    }
  }
}

function inspectLauncherPatternOrMember(node: AstRecord, state: LauncherAstState): void {
  const props = (node.properties as AstRecord[] | undefined) ?? [];
  if (node.type === "ObjectExpression") {
    exemptObjectExpressionKeys(props, state);
  } else if (node.type === "ObjectPattern") {
    for (const prop of props) {
      if (prop.type === "Property") reportForbiddenStaticTexts(prop.key, "destructures forbidden key", state);
    }
  } else if (node.type === "MemberExpression" && node.computed === true) {
    reportForbiddenStaticTexts(node.property, "accesses forbidden member", state);
  }
}

function hasChildProcessCandidate(node: AstRecord): boolean {
  return decodeStaticTexts(node).some((t) => t === STATIC_CANDIDATE_OVERFLOW || /(?:node:)?child_process/u.test(t));
}

function inspectLauncherLiteral(
  node: AstRecord,
  parent: AstRecord | undefined,
  inType: boolean,
  state: LauncherAstState,
): void {
  if (node.type === "TemplateLiteral" && Array.isArray(node.expressions)) {
    if (node.expressions.length > 0) state.findings.push(`${state.name} uses template interpolation`);
    else if (!inType) state.blankRanges.push([node.start as number, node.end as number]);
    else if (hasChildProcessCandidate(node)) state.findings.push(`${state.name} references child_process in type`);
    return;
  }
  if (node.type !== "Literal" || typeof node.value !== "string") return;
  if (inType) {
    if (/(?:node:)?child_process/u.test(node.value))
      state.findings.push(`${state.name} references child_process in type`);
    return;
  }
  const pType = String(parent?.type);
  if (pType !== "ImportDeclaration" && pType !== "ExportNamedDeclaration" && pType !== "ExportAllDeclaration") {
    state.blankRanges.push([node.start as number, node.end as number]);
  }
}

function inspectLauncherNode(
  node: AstRecord,
  parent: AstRecord | undefined,
  inType: boolean,
  state: LauncherAstState,
): void {
  const type = String(node.type);
  if (type === "ImportDeclaration") inspectLauncherImport(node, state);
  if ((type === "ExportNamedDeclaration" || type === "ExportAllDeclaration") && node.source != null) {
    state.findings.push(`${state.name} re-exports external module`);
  }
  if (type === "TSImportEqualsDeclaration" || type === "TSExternalModuleReference") {
    state.findings.push(`${state.name} uses import-equals require`);
  }
  if (type === "ImportExpression" || type === "TSImportType" || type === "MetaProperty") {
    state.findings.push(`${state.name} uses dynamic import or import.meta`);
  }
  if (type === "TSTemplateLiteralType" && hasChildProcessCandidate(node)) {
    state.findings.push(`${state.name} references child_process in type`);
  }
  inspectLauncherLiteral(node, parent, inType, state);
  inspectLauncherPatternOrMember(node, state);
  if (type === "Identifier" && !state.exemptIds.has(node) && FORBIDDEN_LAUNCHER_REFS.has(String(node.name))) {
    state.findings.push(`${state.name} references forbidden runtime symbol ${String(node.name)}`);
  }
}

function isTypeChildContext(parent: AstRecord, key: string, inType: boolean): boolean {
  if (inType) return true;
  const pType = String(parent.type);
  if (WRAPPER_EXPR_TYPES.has(pType)) return key !== "expression";
  if (pType.startsWith("TS")) return true;
  return key === "typeAnnotation" || key === "typeParameters" || key === "typeArguments" || key === "returnType";
}

function astChildRecords(value: unknown): AstRecord[] {
  if (!value || typeof value !== "object") return [];
  const items = Array.isArray(value) ? value : [value];
  return items.filter((item): item is AstRecord => Boolean(item && typeof item === "object" && "type" in item));
}

function walkLauncherAst(
  node: AstRecord,
  parent: AstRecord | undefined,
  inType: boolean,
  state: LauncherAstState,
): void {
  inspectLauncherNode(node, parent, inType, state);
  for (const [key, value] of Object.entries(node)) {
    const nextInType = isTypeChildContext(node, key, inType);
    for (const child of astChildRecords(value)) {
      walkLauncherAst(child, node, nextInType, state);
    }
  }
}

function blankSourceRanges(source: string, ranges: readonly [number, number][]): string {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  let out = "";
  let cursor = 0;
  for (const [start, end] of sorted) {
    if (start < cursor) continue;
    out += `${source.slice(cursor, start)}""`;
    cursor = end;
  }
  return out + source.slice(cursor);
}

function npmLauncherFindings(name: string, source: string): string[] {
  const findings: string[] = [];
  if (/\bshell\s*:\s*true\b/u.test(source)) findings.push(`${name} enables shell: true`);
  if (SHELL_SPAWN_LITERAL.test(source)) findings.push(`${name} spawns a shell executable`);
  if (DENO_SPAWN_LITERAL.test(source)) findings.push(`${name} names a Deno spawn API`);
  for (const line of source.split(/\r?\n/u)) {
    if (BLANKET_GRANT_LITERAL.test(line) && !FLAG_DECL_LITERAL.test(line)) {
      findings.push(`${name} grants blanket permissions`);
      break;
    }
  }
  let parsed: ReturnType<typeof parseSync>;
  try {
    parsed = parseSync(name, source, { lang: "ts", sourceType: "module" });
  } catch {
    findings.push(`${name} imports node:child_process`);
    return findings;
  }
  if (parsed.errors.length > 0 || parsed.comments.length > 0 || parsed.program.hashbang !== null) {
    findings.push(`${name} imports node:child_process`);
    return findings;
  }
  const state: LauncherAstState = { name, findings: [], blankRanges: [], exemptIds: new Set() };
  walkLauncherAst(parsed.program as unknown as AstRecord, undefined, false, state);
  const unblanked = blankSourceRanges(source, state.blankRanges);
  if (/node:child_process|child_process/u.test(unblanked)) {
    findings.push(`${name} imports node:child_process`);
  }
  findings.push(...state.findings);
  return findings;
}

function spawnHostFindings(name: string, source: string): string[] {
  if (name === NPM_LAUNCHER_TEMPLATE_ALLOWANCE) return npmLauncherFindings(name, source);
  const findings: string[] = [];
  if (/node:child_process|child_process/u.test(source)) {
    findings.push(`${name} imports node:child_process`);
  }
  const text = name === RUNTIME_HOOK_TEMPLATE_ALLOWANCE ? source.replace(STRING_LITERAL, '""') : source;
  if (name === "exec.ts") return findings;
  if (/\bDeno\.(?:Command|run|spawn)\b/u.test(text)) findings.push(`${name} names a Deno spawn API`);
  if (name === "main.ts") return findings;
  if (/\bDeno\b/u.test(text)) findings.push(`${name} resolves the Deno host outside the entry/seam`);
  return findings;
}

test("only the exec seam may resolve a product spawn host", () => {
  if (isUnderStryker()) return;
  const root = new URL("../src", import.meta.url).pathname;
  for (const file of sources(root)) {
    const name = file.slice(root.length + 1);
    expect(spawnHostFindings(name, readFileSync(file, "utf8")), name).toEqual([]);
  }
});

test("the generated-text allowance covers runtime.ts string literals and nothing else", () => {
  const literal = 'const body = [\'const s = await new Deno.Command("x").spawn().status;\', "Deno.exit(0);"];\n';
  expect(spawnHostFindings("templates/runtime.ts", literal)).toEqual([]);
  expect(spawnHostFindings("templates/runtime.ts", "const s = new Deno.Command('x');\n")).toEqual([
    "templates/runtime.ts names a Deno spawn API",
    "templates/runtime.ts resolves the Deno host outside the entry/seam",
  ]);
  expect(spawnHostFindings("templates/runtime.ts", "// Deno\nconst x = 1;\n")).toEqual([
    "templates/runtime.ts resolves the Deno host outside the entry/seam",
  ]);
  expect(spawnHostFindings("templates/runtime.ts", 'import "node:child_process";\n')).toEqual([
    "templates/runtime.ts imports node:child_process",
  ]);
  for (const name of ["templates/config.ts", "commands/init.ts", "templates/runtime.tsx", "runtime.ts"]) {
    expect(spawnHostFindings(name, literal), name).toEqual([
      `${name} names a Deno spawn API`,
      `${name} resolves the Deno host outside the entry/seam`,
    ]);
  }
  expect(spawnHostFindings("main.ts", 'const host = "Deno";\n')).toEqual([]);
  expect(spawnHostFindings("exec.ts", "new Deno.Command('x');\n")).toEqual([]);
});

const REJECTED_NPM_LAUNCHER_CASES: readonly string[] = [
  'import { spawnSync } from "node:child_process";\nexport const f = spawnSync;\n',
  'import "child_process";\n',
  'export * from "child_process";\n',
  'export { spawnSync } from "node:child_process";\n',
  'import { createRequire } from "node:module";\nexport const f = createRequire;\n',
  'import mod from "data:text/javascript,export default 1";\nexport const m = mod;\n',
  'import type { SpawnSyncReturns } from "node:child_process";\nexport const ok = 1;\n',
  'export type { SpawnSyncReturns } from "node:child_process";\nexport const ok = 1;\n',
  'type T = "node:child_process";\nexport const ok: T | string = "ok";\n',
  'export const x: "node:child_process" | string = "ok";\n',
  "const { getBuiltinModule: load } = ({} as Record<string, unknown>);\nexport const f = load;\n",
  'export const cp = import("node:child_process");\n',
  'export const cp = import("./helper.ts");\n',
  'export type T = typeof import("node:child_process");\nexport const ok = 1;\n',
  'export const resolved = import.meta.resolve("./helper.ts");\n',
  'export const cp = require("node:child_process");\n',
  "export const p = process.env.PATH;\n",
  "export const m = module;\n",
  "export const g = global;\n",
  "export const gt = globalThis;\n",
  "export const r = Reflect;\n",
  'export const fn = new Function("return 1");\n',
  'export const ev = (0, eval)("1");\n',
  'import { createRequire as mk } from "./helper.ts";\nexport const f = mk;\n',
  '// from "node:child_process"\nexport const ok = 1;\n',
  "/* node:child_process */\nexport const ok = 1;\n",
  '#!/usr/bin/env deno // from "node:child_process"\nexport const ok = 1;\n',
  `export const s = \`\${import("node:child_process")}\`;\n`,
  `export const s = \`\${/* from "node:child_process" */ 1}\`;\n`,
  'export const s = "unterminated node:child_process;\n',
  'export const body = "spawnSync(bin, args, { shell: true })";\n',
  'export const body = \'spawnSync("/bin/sh", ["-c", "id"])\';\n',
  'export const body = "deno run -A src/cli.ts";\n',
  'export const body = "deno run --allow-all src/cli.ts";\n',
  "export const body = 'new Deno.Command(\"x\")';\n",
  "const r1 = /'/; import { spawnSync } from \"node:child_process\"; const r2 = /'/;\n",
  'const r1 = /`/; import { spawnSync } from "node:child_process"; export const x = spawnSync("id"); const r2 = /`/;\n',
  "const { getBuiltinModule: load }: Record<string, unknown> = {};\n",
  "export function f({ process: p }: Record<string, unknown>) { return p; }\n",
  "const { a: { process: p } } = x;\n",
  "const [{ process: p }] = [x];\n",
  'type T<U> = "node:child_process";\n',
  'export const x = "ok" as "node:child_process";\n',
  'interface I { m: "node:child_process"; }\n',
  'export function g() { const x: "node:child_process" = "ok"; return x; }\n',
  'type T = "node:\\x63hild_process";\n',
  'export const f = ({} as Record<string, unknown>)["getBuiltinModule"];\n',
  'import mod = require("node:module");\nexport const x = mod;\n',
  'export import cp = require("node:child_process");\n',
  'export const f = ({} as Record<string, unknown>)[true ? "getBuiltinModule" : "x"];\n',
  'export const f = ({} as Record<string, unknown>)[(0, "process")];\n',
  'export const f = ({} as Record<string, unknown>)[0 || "require"];\n',
  'const { [(0, "getBuiltinModule")]: load } = ({} as Record<string, unknown>); export const f = load;\n',
  'const { [true ? "process" : "x"]: p } = ({} as Record<string, unknown>); export const f = p;\n',
  'const b = true; export const f = ({} as Record<string, unknown>)[(b?"a":"b")+(b?"a":"b")+(b?"a":"b")+(b?"a":"b")+(b?"a":"b")+(b?"a":"b")+(b?"a":"b")];\n',
  "export const body = 'spawnSync(`/bin/sh`, [`-c`, `id`])';\n",
  'export const body = "Deno?.Command(\\"x\\")";\n',
  'export const body = \'Deno["Command"]("x")\';\n',
  `type T = \`node:child_\${"process"}\`;\nexport const ok: T | string = "ok";\n`,
];

test("the npmLauncher.ts string-literal mirror allowance permits only AST-reconciled child_process literals and relative static imports", () => {
  const allowedLauncher = [
    'import { RELEASE_VERSION } from "../version.ts";',
    "export const body = [",
    "  'import { spawnSync } from \"node:child_process\";',",
    '  "node:child_process",',
    "  `spawnSync(bin, args, { stdio: 'inherit', shell: false });`,",
    '].join("\\n");',
    'export const keys = { process: "literal-only", require: "literal-only", version: RELEASE_VERSION };',
    "",
  ].join("\n");
  expect(spawnHostFindings("templates/npmLauncher.ts", allowedLauncher)).toEqual([]);

  for (const other of [
    "templates/runtime.ts",
    "templates/config.ts",
    "exec.ts",
    "main.ts",
    "npmLauncher.ts",
    "templates/npmLauncher.tsx",
  ]) {
    expect(spawnHostFindings(other, allowedLauncher), other).toContain(`${other} imports node:child_process`);
  }

  for (const rejected of REJECTED_NPM_LAUNCHER_CASES) {
    expect(spawnHostFindings("templates/npmLauncher.ts", rejected), rejected).not.toEqual([]);
  }
});

test("the exec boundary forbids probe evasion such as assembled runtime names", () => {
  const runtime = readFileSync(new URL("../src/runtime.ts", import.meta.url), "utf8");
  expect(runtime).not.toMatch(/["']D["']\s*\+\s*["']eno["']/u);
});

test("hostRuntimeIdentity reads mainModule, execPath, and build.standalone from the host seam", () => {
  const baseHost = {
    Command: class {} as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  expect(
    hostRuntimeIdentity({
      ...baseHost,
      mainModule: "file:///repo/src/main.ts",
      execPath: () => "/opt/deno",
      build: { standalone: true },
    } as unknown as ExecHost),
  ).toEqual({ mainModule: "file:///repo/src/main.ts", execPath: "/opt/deno", standalone: true });
  expect(hostRuntimeIdentity(baseHost as ExecHost)).toEqual({
    mainModule: undefined,
    execPath: undefined,
    standalone: undefined,
  });
  expect(
    hostRuntimeIdentity({
      ...baseHost,
      mainModule: 123,
      execPath: () => 456,
      build: { standalone: "yes" },
    } as unknown as ExecHost),
  ).toEqual({ mainModule: undefined, execPath: undefined, standalone: undefined });
  expect(hostRuntimeIdentity(undefined)).toEqual({ mainModule: undefined, execPath: undefined, standalone: undefined });
});

test("a non-NotFound spawn error is rethrown", async () => {
  const host: ExecHost = {
    Command: class {
      constructor() {
        throw new Error("boom");
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  await expect(exec(["tool"], {}, host)).rejects.toThrow("boom");
});

test("a stderr overflow is bounded and killed", async () => {
  const fake = fakeHost(() => ({ stderr: "y".repeat(64), signal: "SIGTERM" }));
  const result = await exec(["tool"], { maxBytes: 8 }, fake.host);
  expect(result.error).toMatchObject({ code: "ENOBUFS" });
  expect(fake.childKills).toContain("SIGTERM");
});

test("an overflow whose child has already exited when it is killed still reports ENOBUFS", async () => {
  const host: ExecHost = {
    Command: class {
      spawn() {
        return {
          pid: 325,
          stdout: stream("x".repeat(64)),
          stderr: stream(""),
          status: Promise.resolve({ code: 0, signal: null }),
          kill() {
            throw new TypeError("the child has already exited");
          },
        };
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake/cwd",
  };
  await expect(exec(["tool"], { maxBytes: 8 }, host)).resolves.toMatchObject({
    status: 0,
    error: { code: "ENOBUFS" },
  });
});

test("execText reports a spawn failure", async () => {
  const host: ExecHost = {
    Command: class {
      constructor() {
        throw Object.assign(new Error("not found"), { name: "NotFound" });
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
  await expect(execText(["absent"], {}, host)).rejects.toThrow("spawn absent ENOENT");
});

test("runOwned tolerates EPERM and rethrows any other group-kill failure", async () => {
  const eperm = fakeHost(() => ({ pid: 789 }), {
    killError: Object.assign(new Error("permission"), { code: "EPERM" }),
  });
  await expect(runOwned(["tool"], {}, eperm.host)).resolves.toMatchObject({ status: 0 });
  const generic = fakeHost(() => ({ pid: 790 }), { killError: new Error("boom") });
  await expect(runOwned(["tool"], {}, generic.host)).rejects.toThrow("boom");
});

test("hostRuntimeVersion reads the operational runtime version", () => {
  const runtime = globalThis as { Deno?: unknown };
  const before = runtime.Deno;
  try {
    runtime.Deno = { version: { deno: "1.44.0" } };
    expect(hostRuntimeVersion()).toBe("1.44.0");
  } finally {
    runtime.Deno = before;
  }
});

test("hostRuntimeVersion is undefined when the host, version or deno value is absent", () => {
  const runtime = globalThis as { Deno?: unknown };
  const before = runtime.Deno;
  try {
    runtime.Deno = { version: {} };
    expect(hostRuntimeVersion()).toBeUndefined();
    runtime.Deno = {};
    expect(hostRuntimeVersion()).toBeUndefined();
    runtime.Deno = undefined;
    expect(hostRuntimeVersion()).toBeUndefined();
  } finally {
    runtime.Deno = before;
  }
});

test("options.input switches stdin to piped, writes UTF-8 bytes, and closes stdin", async () => {
  const written: string[] = [];
  let closed = false;
  const calls: FakeCall[] = [];
  const stdinStream = new WritableStream<Uint8Array>({
    write(chunk) {
      written.push(new TextDecoder().decode(chunk));
    },
    close() {
      closed = true;
    },
  });
  const host: ExecHost = {
    Command: class {
      constructor(program: string, options: Record<string, unknown>) {
        calls.push({ program, options });
      }
      spawn() {
        return {
          pid: 321,
          stdin: stdinStream,
          stdout: stream('{"jsonrpc":"2.0","id":1,"result":{}}\n'),
          stderr: stream(""),
          status: Promise.resolve({ code: 0, signal: null }),
          kill() {},
        };
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake/cwd",
  };
  const payload = '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n';
  const result = await exec(["codegraph", "serve"], { input: payload } as ExecOptions, host);
  expect(calls[0].options.stdin).toBe("piped");
  expect(written.join("")).toBe(payload);
  expect(closed).toBe(true);
  expect(stdinStream.locked).toBe(false);
  expect(result).toMatchObject({ status: 0, stdout: '{"jsonrpc":"2.0","id":1,"result":{}}\n' });
});

test("exec tolerates broken stdin writes, mock hosts without stdin, and a throwing stdin getter, and closes stdin unwritten on empty input", async () => {
  const brokenHost: ExecHost = {
    Command: class {
      spawn() {
        return {
          pid: 322,
          stdin: new WritableStream<Uint8Array>({
            write() {
              throw new Error("EPIPE");
            },
          }),
          stdout: stream(""),
          stderr: stream("early exit\n"),
          status: Promise.resolve({ code: 1, signal: null }),
          kill() {},
        };
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake/cwd",
  };
  await expect(exec(["codegraph"], { input: "hello\n" } as ExecOptions, brokenHost)).resolves.toMatchObject({
    status: 1,
    stderr: "early exit\n",
  });

  const noStdin = fakeHost(() => ({ stdout: "ok\n" }));
  await expect(exec(["codegraph"], { input: "hello\n" } as ExecOptions, noStdin.host)).resolves.toMatchObject({
    status: 0,
    stdout: "ok\n",
  });
  expect(noStdin.calls[0].options.stdin).toBe("piped");

  let emptyClosed = false;
  let emptyWrites = 0;
  const emptyHost: ExecHost = {
    Command: class {
      spawn() {
        return {
          pid: 323,
          stdin: new WritableStream<Uint8Array>({
            write() {
              emptyWrites += 1;
            },
            close() {
              emptyClosed = true;
            },
          }),
          stdout: stream(""),
          stderr: stream(""),
          status: Promise.resolve({ code: 0, signal: null }),
          kill() {},
        };
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake/cwd",
  };
  await expect(exec(["codegraph"], { input: "" } as ExecOptions, emptyHost)).resolves.toMatchObject({ status: 0 });
  expect(emptyWrites).toBe(0);
  expect(emptyClosed).toBe(true);

  const throwingGetterHost: ExecHost = {
    Command: class {
      spawn() {
        return {
          pid: 324,
          get stdin(): WritableStream<Uint8Array> {
            throw new TypeError("Cannot get 'stdin': 'stdin' is not piped");
          },
          stdout: stream("ok\n"),
          stderr: stream(""),
          status: Promise.resolve({ code: 0, signal: null }),
          kill() {},
        };
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake/cwd",
  };
  await expect(exec(["git", "status"], {}, throwingGetterHost)).resolves.toMatchObject({ status: 0, stdout: "ok\n" });
});

test("runOwned detached timeout signals the process group immediately on kill", async () => {
  const groupKills: Array<{ pid: number; signal: string }> = [];
  const childKills: string[] = [];
  let finishHang!: (signal: string | null) => void;
  const detachedHangHost: ExecHost = {
    Command: class {
      spawn() {
        let done = false;
        let closeStdout = () => {};
        let resolveHang = (_v: { code: number; signal: string | null }) => {};
        finishHang = (signal) => {
          if (done) return;
          done = true;
          closeStdout();
          resolveHang({ code: 0, signal });
        };
        const fallback = setTimeout(() => finishHang(null), 60);
        return {
          pid: 654,
          stdout: new ReadableStream<Uint8Array>({
            start(controller) {
              closeStdout = () => {
                clearTimeout(fallback);
                controller.close();
              };
            },
          }),
          stderr: stream(""),
          status: new Promise<{ code: number; signal: string | null }>((r) => {
            resolveHang = r;
          }),
          kill(signal: string) {
            childKills.push(signal);
          },
        };
      }
    } as unknown as ExecHost["Command"],
    kill(pid: number, signal: string) {
      groupKills.push({ pid, signal });
      if (groupKills.length === 1) finishHang(signal);
    },
    cwd: () => "/fake/cwd",
  };
  const groupTimeout = await runOwned(["hang"], { timeoutMs: 10, killSignal: "SIGTERM" }, detachedHangHost);
  expect(groupTimeout.error?.code).toBe("ETIMEDOUT");
  expect(groupKills).toEqual([
    { pid: -654, signal: "SIGTERM" },
    { pid: -654, signal: "SIGKILL" },
  ]);
  expect(childKills).toEqual(["SIGTERM"]);
});

test("runOwned group kill tolerates ESRCH and PermissionDenied and skips non-positive pids while non-detached exec never calls host.kill", async () => {
  const esrchTimeout = fakeHost(() => ({ afterMs: 40, pid: 655 }), {
    killError: Object.assign(new Error("gone"), { code: "ESRCH" }),
  });
  expect((await runOwned(["hang"], { timeoutMs: 5, killSignal: "SIGTERM" }, esrchTimeout.host)).error?.code).toBe(
    "ETIMEDOUT",
  );
  expect(esrchTimeout.childKills).toEqual(["SIGTERM"]);
  const nonPositivePid = fakeHost(() => ({ afterMs: 40, pid: 0 }));
  expect((await runOwned(["hang"], { timeoutMs: 5 }, nonPositivePid.host)).error?.code).toBe("ETIMEDOUT");
  expect(nonPositivePid.kills).toEqual([]);
  const nonDetached = fakeHost(() => ({ afterMs: 40, pid: 656 }));
  expect((await exec(["hang"], { timeoutMs: 5 }, nonDetached.host)).error?.code).toBe("ETIMEDOUT");
  expect(nonDetached.kills).toEqual([]);
  const denoPermissionDenied = fakeHost(() => ({ pid: 657 }), {
    killError: Object.assign(new Error("EPERM: Operation not permitted"), { name: "PermissionDenied" }),
  });
  await expect(runOwned(["tool"], {}, denoPermissionDenied.host)).resolves.toMatchObject({ status: 0 });
});

test("exec options.input enforces maxBytes on UTF-8 byte length before spawning", async () => {
  const exactInput = fakeHost(() => ({ stdout: "ok\n" }));
  await expect(exec(["tool"], { input: "éa", maxBytes: 3 } as ExecOptions, exactInput.host)).resolves.toMatchObject({
    status: 0,
  });
  const oversized = fakeHost(() => ({ stdout: "ok\n" }));
  await expect(exec(["tool"], { input: "éab", maxBytes: 3 } as ExecOptions, oversized.host)).rejects.toThrow(
    "exec input exceeds maxBytes (3)",
  );
  expect(oversized.calls).toEqual([]);
});

test("sanitizeChildToolEnv strips outer CI, runner, git, and superman identity vars while preserving pinned tool bins", () => {
  const kept = {
    PATH: "/usr/bin:/bin",
    HOME: "/home/runner",
    TMPDIR: "/tmp/work",
    CI: "true",
    SUPERMAN_DENO_BIN: "/opt/deno/deno",
    SUPERMAN_NODE_BIN: "/opt/node/node",
    DENO_BIN: "/opt/deno/deno",
    ARCHGATE_BIN: "/opt/archgate/archgate",
    TRIVY_BIN: "/opt/trivy/trivy",
    PNPM_HOME: "/opt/pnpm",
    MY_GITHUB_SAFE: "keep-gh-mid",
    KEEP_GIT_VAL: "keep-git-mid",
    X_GH_SAFE: "keep-gh-short",
    X_RUNNER_SAFE: "keep-runner-mid",
    X_SUPERMAN_SAFE: "keep-superman-mid",
  };
  const stripped = {
    SUPERMAN_WORKFLOW: ".github/workflows/ci.yml",
    SUPERMAN_JOB: "bootstrap (ubuntu-24.04)",
    SUPERMAN_LEG: "linux-x64",
    SUPERMAN_APP_ID: "5526100",
    SUPERMAN_APP_KEY_PATH: "/tmp/app.pem",
    SUPERMAN_APPROVER: "glenn-the-frog",
    SUPERMAN_SLOW_REASON: "budget-exceeded",
    SUPERMAN_PRIOR_FAILURES: "[]",
    SUPERMAN_ORIGINATING_HEAD_SHA: "a".repeat(40),
    SUPERMAN_COVERAGE_REPORT: "/tmp/cov.json",
    SUPERMAN_ALLOW_CANDIDATE_ASSETS: "1",
    RUNNER_NAME: "r3dlex-linux-x64-3",
    RUNNER_OS: "Linux",
    RUNNER_ARCH: "X64",
    RUNNER_TEMP: "/runner/_temp",
    GIT_DIR: "/outer/.git",
    GITHUB_ACTIONS: "true",
    GITHUB_WORKFLOW: "ci",
    GITHUB_JOB: "bootstrap",
    GH_TOKEN: "ghs_secret",
    HEAD_SHA: "b".repeat(40),
    BASE_SHA: "c".repeat(40),
    HEAD_REF: "ticket/superman-v0-49",
    BASE_REF: "main",
  };
  const clean = sanitizeChildToolEnv({ ...kept, ...stripped, GIT_CONFIG_GLOBAL: "/evil/gitconfig" });
  for (const key of Object.keys(stripped)) {
    expect(clean[key], key).toBeUndefined();
    expect(Object.hasOwn(clean, key), `hasOwn:${key}`).toBe(false);
  }
  expect(clean).toEqual({
    ...kept,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
  });
});

function withRestoredDeno(check: (runtime: { Deno?: unknown }) => void): void {
  const runtime = globalThis as { Deno?: unknown };
  const before = runtime.Deno;
  try {
    check(runtime);
  } finally {
    runtime.Deno = before;
  }
}

test("hostRuntimeAllowAll returns undefined when Deno is absent or permissions.querySync is not a function", () => {
  withRestoredDeno((runtime) => {
    runtime.Deno = undefined;
    expect(hostRuntimeAllowAll()).toBeUndefined();
    runtime.Deno = {};
    expect(hostRuntimeAllowAll()).toBeUndefined();
    runtime.Deno = { permissions: { querySync: "not-a-fn" } };
    expect(hostRuntimeAllowAll()).toBeUndefined();
  });
});

test("hostRuntimeAllowAll preserves receiver binding on permissions.querySync and returns true when all seven classes are granted", () => {
  withRestoredDeno((runtime) => {
    const permsObj = {
      tag: "receiver-ok",
      querySync(this: { tag?: string }, desc: { name: string }) {
        if (this?.tag !== "receiver-ok") throw new Error("lost receiver");
        return { state: desc.name ? "granted" : "denied" };
      },
    };
    runtime.Deno = { permissions: permsObj };
    expect(hostRuntimeAllowAll()).toBe(true);
  });
});

test("hostRuntimeAllowAll returns false when any of the seven Deno permission classes is not granted", () => {
  withRestoredDeno((runtime) => {
    for (const denied of ["read", "write", "env", "run", "net", "ffi", "sys"]) {
      runtime.Deno = {
        permissions: {
          querySync: ({ name }: { name: string }) => ({ state: name === denied ? "prompt" : "granted" }),
        },
      };
      expect(hostRuntimeAllowAll(), denied).toBe(false);
    }
  });
});

test("hostRuntimeAllowAll returns false on a nullish descriptor result and undefined when querySync throws", () => {
  withRestoredDeno((runtime) => {
    runtime.Deno = { permissions: { querySync: () => undefined } };
    expect(hostRuntimeAllowAll()).toBe(false);
    runtime.Deno = {
      permissions: {
        querySync: () => {
          throw new Error("boom");
        },
      },
    };
    expect(hostRuntimeAllowAll()).toBeUndefined();
  });
});

function chunkedHost(
  chunks: readonly (string | Uint8Array)[],
  options: { closeAfterMs?: number; ignoreKill?: boolean } = {},
) {
  const childKills: string[] = [];
  const groupKills: { pid: number; signal: string }[] = [];
  let pulled = 0;
  const host: ExecHost = {
    Command: class {
      spawn() {
        let settle!: (value: { code: number; signal: string | null }) => void;
        const status = new Promise<{ code: number; signal: string | null }>((resolve) => {
          settle = resolve;
        });
        let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
        let done = false;
        let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
        const finish = (code: number, signal: string | null) => {
          if (done) return;
          done = true;
          if (fallbackTimer) clearTimeout(fallbackTimer);
          try {
            controllerRef?.close();
          } catch {}
          settle({ code, signal });
        };
        if (options.closeAfterMs !== undefined) {
          fallbackTimer = setTimeout(() => finish(0, "SIGTERM"), options.closeAfterMs);
        }
        const stdout = new ReadableStream<Uint8Array>(
          {
            start(controller) {
              controllerRef = controller;
            },
            pull(controller) {
              if (pulled < chunks.length) {
                const next = chunks[pulled] as string | Uint8Array;
                pulled += 1;
                controller.enqueue(typeof next === "string" ? new TextEncoder().encode(next) : next);
                if (pulled === chunks.length && options.closeAfterMs === undefined) finish(0, null);
              }
            },
          },
          { highWaterMark: 0 },
        );
        return {
          pid: 901,
          stdout,
          stderr: stream(""),
          status,
          kill(signal: string) {
            childKills.push(signal);
            if (!options.ignoreKill) finish(0, signal);
          },
        };
      }
    } as unknown as ExecHost["Command"],
    kill(pid: number, signal: string) {
      groupKills.push({ pid, signal });
    },
    cwd: () => "/fake/cwd",
  };
  return { host, childKills, groupKills, pulled: () => pulled };
}

function stoppedEarlyFlag(result: unknown): boolean | undefined {
  return (result as { stoppedEarly?: boolean }).stoppedEarly;
}

test("stopOnStdoutLine kills the child early on a matching completed line split across chunks and sets stoppedEarly", async () => {
  const seenLines: string[] = [];
  const chunked = chunkedHost(
    [
      new Uint8Array([0x0a, 0x61, 0x0d, 0x62, 0x0a, 0xc3]),
      new Uint8Array([0xa9, 0x0a, ...new TextEncoder().encode("Found 3 equivalent mutant(s)\nTesting 1")]),
      "3 mutation(s)\r\n",
      "Running tests...\n",
    ],
    { closeAfterMs: 40 },
  );
  const result = await runOwned(
    ["mix", "muex"],
    {
      stopOnStdoutLine: (line: string) => {
        seenLines.push(line);
        return /^Testing [1-9]\d* mutation\(s\)[ \t]*$/u.test(line);
      },
    } as ExecOptions,
    chunked.host,
  );
  expect(stoppedEarlyFlag(result)).toBe(true);
  expect(result.error).toBeUndefined();
  expect(seenLines).toEqual(["", "a\rb", "é", "Found 3 equivalent mutant(s)", "Testing 13 mutation(s)"]);
  expect(result.stdout).toBe("\na\rb\né\nFound 3 equivalent mutant(s)\nTesting 13 mutation(s)\r\n");
  expect(result.stdout).not.toContain("Running tests...");
  expect(chunked.pulled()).toBe(3);
  expect(chunked.childKills).toEqual(["SIGKILL"]);
  expect(chunked.groupKills).toContainEqual({ pid: -901, signal: "SIGKILL" });
});

test("stopOnStdoutLine lets the child finish naturally across many chunks in linear time without stoppedEarly when no line matches", async () => {
  const chunks = Array.from({ length: 2_000 }, (_, i) => `progress line ${i}\n`);
  let lineCount = 0;
  const chunked = chunkedHost(chunks);
  const result = await exec(
    ["mix", "muex"],
    {
      stopOnStdoutLine: (line: string) => {
        lineCount += 1;
        return line.startsWith("Testing ");
      },
    } as ExecOptions,
    chunked.host,
  );
  expect(result.status).toBe(0);
  expect(stoppedEarlyFlag(result)).toBeUndefined();
  expect(lineCount).toBe(2_000);
  expect(chunked.childKills).toEqual([]);
});

test("stopOnStdoutLine preserves ENOBUFS precedence when a stdout chunk exceeds maxBytes", async () => {
  const chunked = chunkedHost(["Testing 13 mutation(s)\n"]);
  const result = await exec(
    ["mix", "muex"],
    { maxBytes: 8, stopOnStdoutLine: (line: string) => line.includes("Testing") } as ExecOptions,
    chunked.host,
  );
  expect(result.error?.code).toBe("ENOBUFS");
  expect(stoppedEarlyFlag(result)).toBeUndefined();
});

test("stopOnStdoutLine preserves ETIMEDOUT precedence when the child ignores early kill", async () => {
  const chunked = chunkedHost(["Testing 13 mutation(s)\n", "after stop\n"], { closeAfterMs: 60, ignoreKill: true });
  const result = await exec(
    ["mix", "muex"],
    { timeoutMs: 10, stopOnStdoutLine: (line: string) => line.includes("Testing") } as ExecOptions,
    chunked.host,
  );
  expect(chunked.pulled()).toBe(1);
  expect(result.stdout).toBe("Testing 13 mutation(s)\n");
  expect(chunked.childKills).toEqual(["SIGTERM", "SIGTERM"]);
  expect(result.error?.code).toBe("ETIMEDOUT");
  expect(stoppedEarlyFlag(result)).toBeUndefined();
});

test("stopOnStdoutLine buffers 20,000 non-newline chunks in linear time before matching a trailing trigger line", async () => {
  const chunks = Array.from({ length: 20_000 }, () => "x".repeat(50));
  chunks.push("\nTesting 1 mutation(s)\n", "ignored tail\n");
  const seenLengths: number[] = [];
  const chunked = chunkedHost(chunks, { closeAfterMs: scaledTimingBudgetMs(200) });
  const startedAt = performance.now();
  const result = await runOwned(
    ["mix", "muex"],
    {
      maxBytes: 2_000_000,
      stopOnStdoutLine: (line: string) => {
        seenLengths.push(line.length);
        return /^Testing [1-9]\d* mutation\(s\)$/u.test(line);
      },
    } as ExecOptions,
    chunked.host,
  );
  expect(performance.now() - startedAt).toBeLessThan(scaledTimingBudgetMs(1_000));
  expect(stoppedEarlyFlag(result)).toBe(true);
  expect(seenLengths).toEqual([1_000_000, "Testing 1 mutation(s)".length]);
  expect(chunked.pulled()).toBe(20_001);
});

test("nodeHost refuses to signal pid 0, -1, or unowned pids while allowing spawned child pids", async () => {
  const host = nodeHost();
  const otherHost = nodeHost();
  const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
  try {
    for (const badPid of [0, -0, 1, -1, 999_999, -999_999, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(() => host.kill(badPid, "SIGKILL"), String(badPid)).toThrow(RangeError);
    }
    expect(killSpy).not.toHaveBeenCalled();

    const owned = await runOwned(
      [process.execPath, "-e", "process.exit(0)"],
      { env: { PATH: process.env.PATH } },
      host,
    );
    expect(owned.status).toBe(0);
    expect(owned.pid).toBeGreaterThan(0);
    const ownedPid = owned.pid as number;
    expect(killSpy).toHaveBeenCalledWith(-ownedPid, "SIGKILL");
    expect(() => otherHost.kill(ownedPid, "SIGKILL")).toThrow(RangeError);
    expect(() => otherHost.kill(-ownedPid, "SIGKILL")).toThrow(RangeError);

    killSpy.mockClear();
    const nonDetached = await exec(
      [process.execPath, "-e", "process.exit(0)"],
      { env: { PATH: process.env.PATH } },
      host,
    );
    expect(nonDetached.status).toBe(0);
    const nonDetachedPid = nonDetached.pid as number;
    expect(() => host.kill(-nonDetachedPid, "SIGKILL")).toThrow(RangeError);
    expect(() => host.kill(nonDetachedPid, "SIGKILL")).toThrow(RangeError);
    expect(killSpy).not.toHaveBeenCalled();
  } finally {
    killSpy.mockRestore();
  }
});

type StoppableChild = {
  program: string;
  pid: number;
  signals: string[];
  write: (text: string) => void;
  exit: (code: number) => void;
  closeOutput: () => void;
};

type StoppableHost = {
  host: StopHost;
  children: StoppableChild[];
  groupSignals: { pid: number; signal: string }[];
  receive: (signal: string) => void;
};

function stoppableHost(options: { killError?: unknown } = {}): StoppableHost {
  const children: StoppableChild[] = [];
  const groupSignals: { pid: number; signal: string }[] = [];
  const listeners = new Map<string, () => void>();

  class Command {
    constructor(private readonly program: string) {}

    spawn() {
      const status = Promise.withResolvers<{ code: number; signal: string | null }>();
      const outputs: ReadableStreamDefaultController<Uint8Array>[] = [];
      const openStream = () =>
        new ReadableStream<Uint8Array>({
          start(controller) {
            outputs.push(controller);
          },
        });
      const child: StoppableChild = {
        program: this.program,
        pid: 1000 + children.length,
        signals: [],
        write: (text) => outputs[0]?.enqueue(new TextEncoder().encode(text)),
        exit: (code) => status.resolve({ code, signal: null }),
        closeOutput: () => {
          for (const output of outputs.splice(0)) output.close();
        },
      };
      children.push(child);
      return {
        pid: child.pid,
        stdout: openStream(),
        stderr: openStream(),
        status: status.promise,
        kill(signal: string) {
          child.signals.push(signal);
          if (options.killError) throw options.killError;
        },
      };
    }
  }

  return {
    host: {
      Command: Command as unknown as ExecHost["Command"],
      kill(pid: number, signal: string) {
        groupSignals.push({ pid, signal });
        if (options.killError) throw options.killError;
      },
      cwd: () => "/fake/cwd",
      addSignalListener(signal, listener) {
        listeners.set(signal, listener);
      },
    },
    children,
    groupSignals,
    receive(signal) {
      listeners.get(signal)?.();
    },
  };
}

async function freshExec(): Promise<typeof import("../src/exec.ts")> {
  vi.resetModules();
  const fresh = await import("../src/exec.ts");
  expect(fresh.listenForStop).toBeTypeOf("function");
  return fresh;
}

afterEach(() => {
  vi.useRealTimers();
});

test.each([
  ["SIGINT", 130],
  ["SIGTERM", 143],
  ["SIGHUP", 129],
])(
  "the first signal %s sends SIGTERM to an owned child's group and to any other child itself",
  async (signal, exitCode) => {
    vi.useFakeTimers();
    const { exec, listenForStop, requestedStop, runOwned } = await freshExec();
    const fake = stoppableHost();
    listenForStop(fake.host, () => {});
    void runOwned(["owned"], {}, fake.host);
    void exec(["plain"], {}, fake.host);
    expect(requestedStop()).toBeUndefined();

    fake.receive(signal);

    expect(requestedStop()).toEqual({ signal, exitCode });
    expect(fake.groupSignals).toEqual([{ pid: -1000, signal: "SIGTERM" }]);
    expect(fake.children.map((child) => child.signals)).toEqual([[], ["SIGTERM"]]);
  },
);

test("three seconds after the first signal SIGKILL goes to the calls that have not returned, and to no other", async () => {
  vi.useFakeTimers();
  const { exec, listenForStop, runOwned } = await freshExec();
  const fake = stoppableHost();
  listenForStop(fake.host, () => {});
  void runOwned(["ended-but-output-is-held"], {}, fake.host);
  void exec(["ignores-sigterm"], {}, fake.host);
  const returned = exec(["obeys"], {}, fake.host);

  fake.receive("SIGINT");
  fake.children[0]?.exit(0);
  fake.children[2]?.exit(0);
  fake.children[2]?.closeOutput();
  await returned;
  await vi.advanceTimersByTimeAsync(2_999);
  expect(fake.groupSignals).toEqual([{ pid: -1000, signal: "SIGTERM" }]);
  expect(fake.children[1]?.signals).toEqual(["SIGTERM"]);

  await vi.advanceTimersByTimeAsync(1);
  expect(fake.groupSignals).toEqual([
    { pid: -1000, signal: "SIGTERM" },
    { pid: -1000, signal: "SIGKILL" },
  ]);
  expect(fake.children[1]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
  expect(fake.children[2]?.signals).toEqual(["SIGTERM"]);
});

test.each(["SIGINT", "SIGTERM", "SIGHUP"])(
  "a further signal %s sends SIGKILL at once, and the first signal stays the one that counts",
  async (further) => {
    vi.useFakeTimers();
    const { exec, listenForStop, requestedStop } = await freshExec();
    const fake = stoppableHost();
    listenForStop(fake.host, () => {});
    void exec(["ignores-sigterm"], {}, fake.host);

    fake.receive("SIGHUP");
    fake.receive(further);

    expect(fake.children[0]?.signals).toEqual(["SIGTERM", "SIGKILL"]);
    expect(requestedStop()).toEqual({ signal: "SIGHUP", exitCode: 129 });
  },
);

test("a call that something still holds open returns one second after SIGKILL", async () => {
  vi.useFakeTimers();
  const { exec, listenForStop } = await freshExec();
  const fake = stoppableHost();
  listenForStop(fake.host, () => {});
  const held = vi.fn();
  void exec(["held"], {}, fake.host).then(held);

  fake.receive("SIGTERM");
  fake.receive("SIGTERM");
  await vi.advanceTimersByTimeAsync(999);
  expect(held).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);

  expect(held).toHaveBeenCalledExactlyOnceWith({
    status: null,
    signal: null,
    stdout: "",
    stderr: "",
    pid: 1000,
    error: { code: "ECANCELED", message: "spawn held ECANCELED: superman was stopped by SIGTERM" },
  });
});

test("a call that was open at the signal fails although its child ends with 0, and a later call starts nothing", async () => {
  const { exec, listenForStop, runOwned } = await freshExec();
  const fake = stoppableHost();
  listenForStop(fake.host, () => {});
  const open = exec(["open"], {}, fake.host);
  fake.receive("SIGINT");
  fake.children[0]?.exit(0);
  fake.children[0]?.closeOutput();

  const canceled = (program: string) => ({
    status: null,
    error: { code: "ECANCELED", message: `spawn ${program} ECANCELED: superman was stopped by SIGINT` },
  });
  expect(await open).toMatchObject(canceled("open"));
  expect(await exec(["later"], {}, fake.host)).toMatchObject(canceled("later"));
  expect(await runOwned(["later-owned"], {}, fake.host)).toMatchObject(canceled("later-owned"));
  expect(fake.children.map((child) => child.program)).toEqual(["open"]);
  expect(fake.groupSignals).toEqual([]);
});

test("a child that is already gone at the signal does not keep the others from getting theirs", async () => {
  vi.useFakeTimers();
  const { exec, listenForStop, runOwned } = await freshExec();
  const fake = stoppableHost({ killError: Object.assign(new Error("no such process"), { code: "ESRCH" }) });
  listenForStop(fake.host, () => {});
  void runOwned(["first"], {}, fake.host);
  void exec(["second"], {}, fake.host);
  void exec(["third"], {}, fake.host);

  fake.receive("SIGINT");

  expect(fake.groupSignals).toEqual([{ pid: -1000, signal: "SIGTERM" }]);
  expect(fake.children.map((child) => child.signals)).toEqual([[], ["SIGTERM"], ["SIGTERM"]]);
});

test("superman ends one second after its last open call has returned", async () => {
  vi.useFakeTimers();
  const { exec, listenForStop } = await freshExec();
  const fake = stoppableHost();
  const end = vi.fn();
  listenForStop(fake.host, end);
  const first = exec(["first"], {}, fake.host);
  const last = exec(["last"], {}, fake.host);
  const finish = async (index: number, call: Promise<unknown>) => {
    fake.children[index]?.exit(0);
    fake.children[index]?.closeOutput();
    await call;
  };

  fake.receive("SIGTERM");
  await finish(0, first);
  await vi.advanceTimersByTimeAsync(1_500);
  await finish(1, last);
  await vi.advanceTimersByTimeAsync(999);
  expect(end).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);
  expect(end).toHaveBeenCalledExactlyOnceWith({ signal: "SIGTERM", exitCode: 143 });
});

test("superman ends one second after the signal when no call is open", async () => {
  vi.useFakeTimers();
  const { exec, listenForStop } = await freshExec();
  const fake = stoppableHost();
  const end = vi.fn();
  listenForStop(fake.host, end);
  const returned = exec(["returned"], {}, fake.host);
  fake.children[0]?.exit(0);
  fake.children[0]?.closeOutput();
  await returned;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(end).not.toHaveBeenCalled();

  fake.receive("SIGINT");
  await vi.advanceTimersByTimeAsync(999);
  expect(end).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(end).toHaveBeenCalledExactlyOnceWith({ signal: "SIGINT", exitCode: 130 });
  expect(fake.children[0]?.signals).toEqual([]);
});

test("a call that failed with an exception is not open any more at the signal", async () => {
  vi.useFakeTimers();
  const { exec, listenForStop } = await freshExec();
  const fake = stoppableHost();
  const end = vi.fn();
  listenForStop(fake.host, end);
  const failing = exec(
    ["fails"],
    {
      stopOnStdoutLine: () => {
        throw new Error("unreadable line");
      },
    },
    fake.host,
  );
  fake.children[0]?.write("line\n");
  await expect(failing).rejects.toThrow("unreadable line");

  fake.receive("SIGHUP");
  await vi.advanceTimersByTimeAsync(1_000);

  expect(fake.children[0]?.signals).toEqual([]);
  expect(end).toHaveBeenCalledExactlyOnceWith({ signal: "SIGHUP", exitCode: 129 });
});

type ByteExec = (
  argv: readonly string[],
  options: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
    maxBytes?: number;
    stderrMaxBytes?: number;
    killSignal?: "SIGTERM" | "SIGKILL";
    onStdoutChunk: (chunk: Uint8Array) => void | Promise<void>;
  },
  host?: ExecHost,
) => Promise<{
  status: number | null;
  signal: string | null;
  stderr: string;
  error?: { code: string; message: string };
  pid?: number;
}>;

async function byteExec(): Promise<ByteExec> {
  vi.resetModules();
  const module = await import("../src/exec.ts");
  const candidate = (module as unknown as { execBytes?: ByteExec }).execBytes;
  expect(candidate).toBeTypeOf("function");
  if (!candidate) throw new Error("execBytes is missing");
  return candidate;
}

function streamHost(
  stdout: ReadableStream<Uint8Array>,
  stderr: ReadableStream<Uint8Array> = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.close();
    },
  }),
): ExecHost {
  return {
    Command: class {
      spawn() {
        return {
          pid: 123,
          stdout,
          stderr,
          status: Promise.resolve({ code: 0, signal: null }),
          kill() {},
        };
      }
    } as unknown as ExecHost["Command"],
    kill() {},
    cwd: () => "/fake",
  };
}

test("execBytes preserves NUL, invalid UTF-8, and multibyte sequences split across chunks", async () => {
  const run = await byteExec();
  const expected = Uint8Array.from([0x00, 0xff, 0xfe, 0x80, 0xc3, 0x28, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x92, 0xa9]);
  const fake = fakeHost(() => ({
    stdoutChunks: [expected.slice(0, 5), expected.slice(5, 8), expected.slice(8, 11), expected.slice(11)],
  }));
  const received: Uint8Array[] = [];
  const result = await run(
    ["git", "show"],
    {
      maxBytes: expected.length,
      onStdoutChunk: (chunk) => {
        received.push(chunk.slice());
      },
    },
    fake.host,
  );
  expect(result.error).toBeUndefined();
  expect(result).not.toHaveProperty("stdout");
  expect(Buffer.concat(received)).toEqual(Buffer.from(expected));
});

test("execBytes spawns non-detached so the child is owned by this process", async () => {
  const run = await byteExec();
  const fake = fakeHost(() => ({ stdoutChunks: [Uint8Array.of(1, 2, 3)] }));
  const received: Uint8Array[] = [];
  const result = await run(
    ["git", "show", "HEAD:blob.bin"],
    {
      onStdoutChunk: (chunk) => {
        received.push(chunk.slice());
      },
    },
    fake.host,
  );
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(fake.calls).toHaveLength(1);
  expect(fake.calls[0].options.detached).toBe(false);
  expect(Buffer.concat(received)).toEqual(Buffer.from([1, 2, 3]));
});

test("execBytes applies independent exact caps and reports ENOBUFS on either overflow", async () => {
  const run = await byteExec();
  const exact = fakeHost(() => ({
    stdoutChunks: [new Uint8Array(4).fill(1)],
    stderrChunks: [new Uint8Array(8).fill(0x73)],
  }));
  const exactResult = await run(["tool"], { maxBytes: 4, stderrMaxBytes: 8, onStdoutChunk: () => {} }, exact.host);
  expect(exactResult.error).toBeUndefined();
  expect(exactResult.stderr).toHaveLength(8);
  expect(exact.childKills).toEqual([]);

  const stdoutOverflow = fakeHost(() => ({ stdout: "12345", signal: "SIGTERM" }));
  const stdoutResult = await run(
    ["tool"],
    { maxBytes: 4, stderrMaxBytes: 8, onStdoutChunk: () => {} },
    stdoutOverflow.host,
  );
  expect(stdoutResult.error).toMatchObject({ code: "ENOBUFS" });
  expect(stdoutOverflow.childKills).toEqual(["SIGTERM"]);

  const stderrOverflow = fakeHost(() => ({ stdout: "1234", stderr: "123456789", signal: "SIGTERM" }));
  const stderrResult = await run(
    ["tool"],
    { maxBytes: 4, stderrMaxBytes: 8, onStdoutChunk: () => {} },
    stderrOverflow.host,
  );
  expect(stderrResult.error).toMatchObject({ code: "ENOBUFS" });
  expect(stderrOverflow.childKills).toEqual(["SIGTERM"]);

  const simultaneous = fakeHost(() => ({
    stdoutChunks: [new Uint8Array(32_768).fill(1), new Uint8Array(32_768).fill(2)],
    stderrChunks: [new Uint8Array(32_768).fill(0x73), new Uint8Array(32_768).fill(0x73)],
  }));
  let received = 0;
  const simultaneousResult = await run(
    ["tool"],
    {
      maxBytes: 65_536,
      stderrMaxBytes: 65_536,
      onStdoutChunk: (chunk) => {
        received += chunk.byteLength;
      },
    },
    simultaneous.host,
  );
  expect(simultaneousResult.error).toBeUndefined();
  expect(received).toBe(65_536);
  expect(simultaneousResult.stderr).toHaveLength(65_536);
});

test("execBytes drains stderr while stdout is still flowing", async () => {
  const run = await byteExec();
  let markStderrStarted: () => void = () => {};
  const stderrStarted = new Promise<void>((resolve) => {
    markStderrStarted = resolve;
  });
  let first = true;
  const stdout = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (first) {
        first = false;
        controller.enqueue(Uint8Array.of(1));
        return;
      }
      await stderrStarted;
      controller.enqueue(Uint8Array.of(2));
      controller.close();
    },
  });
  const stderr = new ReadableStream<Uint8Array>({
    pull(controller) {
      markStderrStarted();
      controller.enqueue(Uint8Array.of(0x73));
      controller.close();
    },
  });
  const received: number[] = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      run(
        ["tool"],
        {
          onStdoutChunk: (chunk) => {
            received.push(...chunk);
          },
        },
        streamHost(stdout, stderr),
      ),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("stdout waited for stderr")), scaledTimingBudgetMs(100));
      }),
    ]);
    expect(result.error).toBeUndefined();
    expect(received).toEqual([1, 2]);
    expect(result.stderr).toBe("s");
  } finally {
    if (timer) clearTimeout(timer);
  }
});

test("execBytes timeout kills the child and sink failures terminate the read", async () => {
  const run = await byteExec();
  const slow = fakeHost(() => ({ afterMs: 20 }));
  const timedOut = await run(["slow"], { timeoutMs: 5, onStdoutChunk: () => {} }, slow.host);
  expect(timedOut).toMatchObject({ status: null, signal: "SIGTERM", error: { code: "ETIMEDOUT" } });
  expect(slow.childKills).toEqual(["SIGTERM"]);

  const failing = fakeHost(() => ({ stdoutChunks: [Uint8Array.of(1)], signal: "SIGTERM" }));
  await expect(
    run(
      ["tool"],
      {
        onStdoutChunk: () => {
          throw new Error("destination write failed");
        },
      },
      failing.host,
    ),
  ).rejects.toThrow("destination write failed");
  expect(failing.childKills).toEqual(["SIGTERM"]);
});

test("execBytes bounds in-flight bytes independently of blob length across chunk boundaries", async () => {
  const run = await byteExec();
  for (const [total, chunkSize] of [
    [65_537, 4_096],
    [1_048_577, 65_536],
    [8_388_609, 65_536],
  ] as const) {
    let produced = 0;
    let consumed = 0;
    let active = 0;
    let maxActive = 0;
    let maxPending = 0;
    const stdout = new ReadableStream<Uint8Array>({
      pull(controller) {
        const length = Math.min(chunkSize, total - produced);
        if (length === 0) {
          controller.close();
          return;
        }
        produced += length;
        controller.enqueue(new Uint8Array(length));
        maxPending = Math.max(maxPending, produced - consumed);
      },
    });
    await run(
      ["tool"],
      {
        maxBytes: total,
        onStdoutChunk: async (chunk) => {
          active += 1;
          maxActive = Math.max(maxActive, active);
          await new Promise((resolve) => setTimeout(resolve, 0));
          consumed += chunk.byteLength;
          active -= 1;
        },
      },
      streamHost(stdout),
    );
    expect(consumed).toBe(total);
    expect(maxActive).toBe(1);
    expect(maxPending).toBeLessThanOrEqual(chunkSize * 2);
  }
});

test("existing exec retains its one MiB default cap", async () => {
  const exact = fakeHost(() => ({ stdout: "x".repeat(1024 * 1024) }));
  await expect(exec(["tool"], {}, exact.host)).resolves.toMatchObject({ status: 0 });
  const overflow = fakeHost(() => ({ stdout: "x".repeat(1024 * 1024 + 1), signal: "SIGTERM" }));
  await expect(exec(["tool"], {}, overflow.host)).resolves.toMatchObject({ error: { code: "ENOBUFS" } });
});
