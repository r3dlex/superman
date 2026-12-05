/// <reference path="../rules.d.ts" />

// One exec-seam definition: the runtime's exec module, one per runtime. The
// product's seam is `src/exec.ts` (ADR 0016); the operational Deno root's seam
// is `.superman/deno-bootstrap/exec.ts`.
const EXEC_SEAMS = ["src/exec.ts", ".superman/deno-bootstrap/exec.ts"];
// Product source files under `src/` (all JS/TS extensions in scope, distinct
// from Deno config JSON files that may also live under `src/`).
const PRODUCT_SOURCE = /^(?:src\/).*\.[cm]?[jt]sx?$/u;
const CHILD_PROCESS =
  /(from\s+["'](node:)?child_process["'])|(require\(\s*["'](node:)?child_process["']\s*\))|(import\(\s*["'](node:)?child_process["']\s*\))/u;
const SHELL_TRUE = /\bshell\s*:\s*true\b/u;

// The Deno runtime graph plus the product `src/` tree (ticket 34, bullet 2):
// product code already executes under Deno behind `src/exec.ts`, so SUP-002
// enforces the Deno spawn boundary across `src/` too. SUP-001, SUP-003 and
// SUP-006 keep their bootstrap-only `DENO_SOURCE` scope until Row A1 (Deno
// cutover). Archgate 0.61.0's rule-file security scan blocks imports between
// rule files, so the shared vocabulary is repeated here.
const SOURCE = /\.[cm]?[jt]sx?$/u;
const DENO_SOURCE = /^(?:src\/|\.superman\/deno-bootstrap\/|\.scratch\/superman-v0\/)/u;
const DENO_CONFIG = /(?:^|\/)(?:deno\.jsonc?|import_map\.json)$/u;
const DENO_ROOT = /^\.superman\/deno-bootstrap\//u;
// Decision 56 & 60: `src/templates/runtime.ts` renders the generated hook body
// as string literals naming `Deno.Command`. That file alone blanks string
// literals and template quasis (via an AST-validated scanner matching SUP-005
// instead of Archgate 0.61.0's defective `tree.comments`) and also checks the
// TypeScript AST for computed, cast, chained, logical, destructured and
// Reflect.get Deno spawns so executable code, `${...}` expressions, comments,
// `SHELL_EXECUTABLE` and every other `src/` file stay enforced strictly.
const GENERATED_HOOK_TEMPLATE = "src/templates/runtime.ts";
const SPAWN_APIS = ["Command", "run", "spawn"] as const;
const SPAWN_API_SET = new Set<string>(SPAWN_APIS);
// ADR 0016: `Deno.Command` is the sole Deno spawn API and it belongs to the
// runtime's exec seam. No shell, no `node:child_process` bypass and no blanket
// permission grant.
const DENO_SPAWN = new RegExp(`\\bDeno\\.(${SPAWN_APIS.join("|")})\\b`, "u");
// A shell interpreter as the spawned executable, which covers the `sh -c`,
// `bash -c` and `cmd /c` command-string forms.
const SHELL_EXECUTABLE =
  /\bDeno\.(?:Command|run|spawn)\([^)]*["'](?:[^"']*\/)?(?:sh|bash|zsh|dash|ksh|cmd)(?:\.exe)?["']/u;
const BLANKET_PERMISSION = /(?:--allow-all\b|(?<![\w-])-A(?![\w-]))/u;
// A literal that holds only the flag names it; it does not grant it.
const FLAG_DECLARATION = /\[\s*["'](?:--allow-all|-A)["']\s*\]|[:=]\s*["'](?:--allow-all|-A)["']\s*[,;}]/u;
const LINE_TERMINATOR = /[\r\n\u2028\u2029]/u;

const WRAPPER_TYPES = new Set([
  "TSAsExpression",
  "TSNonNullExpression",
  "ParenthesizedExpression",
  "TSSatisfiesExpression",
  "TSTypeAssertion",
  "ChainExpression",
]);

function reportDenoSpawn(ctx: RuleContext, file: string, line: number, api: string): void {
  ctx.report.violation({
    message: `Deno.${api} outside the exec seam`,
    file,
    line,
    fix: "Call the spawn helper exported by the runtime's exec.ts instead",
  });
}

function unwrapExpr(node: EsTreeNode | undefined): EsTreeNode | undefined {
  let current = node;
  while (current && WRAPPER_TYPES.has(current.type)) {
    current = current.expression as EsTreeNode | undefined;
  }
  return current;
}

function staticStringValue(node: EsTreeNode | undefined): string | undefined {
  const target = unwrapExpr(node);
  if (!target) return undefined;
  if (target.type === "Literal" && typeof target.value === "string") return target.value;
  if (target.type === "BinaryExpression" && target.operator === "+") {
    const left = staticStringValue(target.left as EsTreeNode | undefined);
    const right = staticStringValue(target.right as EsTreeNode | undefined);
    return left !== undefined && right !== undefined ? left + right : undefined;
  }
  if (target.type === "TemplateLiteral") {
    const expressions = (target.expressions as EsTreeNode[] | undefined) ?? [];
    const quasis = (target.quasis as { value?: { cooked?: unknown; raw?: unknown } }[] | undefined) ?? [];
    let out = "";
    for (let idx = 0; idx < quasis.length; idx++) {
      const part = quasis[idx]?.value?.cooked ?? quasis[idx]?.value?.raw;
      if (typeof part !== "string") return undefined;
      out += part;
      if (idx < expressions.length) {
        const expr = staticStringValue(expressions[idx]);
        if (expr === undefined) return undefined;
        out += expr;
      }
    }
    return out;
  }
  return undefined;
}

function staticPropertyName(
  node: EsTreeNode | undefined,
  computed: boolean,
  allowUncomputedLiteral = false,
): string | undefined {
  const target = unwrapExpr(node);
  if (!target) return undefined;
  if (!computed && target.type === "Identifier") return String(target.name);
  if (computed || allowUncomputedLiteral) return staticStringValue(target);
  return undefined;
}

function isReflectGet(node: EsTreeNode | undefined): EsTreeNode[] | undefined {
  const target = unwrapExpr(node);
  if (target?.type !== "CallExpression") return undefined;
  const callee = unwrapExpr(target.callee as EsTreeNode | undefined);
  if (callee?.type !== "MemberExpression") return undefined;
  const receiver = unwrapExpr(callee.object as EsTreeNode | undefined);
  const isReflect =
    (receiver?.type === "Identifier" && receiver.name === "Reflect") ||
    (receiver?.type === "MemberExpression" &&
      staticPropertyName(receiver.property as EsTreeNode | undefined, Boolean(receiver.computed)) === "Reflect");
  if (!isReflect) return undefined;
  if (staticPropertyName(callee.property as EsTreeNode | undefined, Boolean(callee.computed)) !== "get") {
    return undefined;
  }
  return target.arguments as EsTreeNode[] | undefined;
}

function isDenoTarget(node: EsTreeNode | undefined): boolean {
  const target = unwrapExpr(node);
  if (!target) return false;
  if (target.type === "Identifier" && target.name === "Deno") return true;
  if (target.type === "MemberExpression") {
    return staticPropertyName(target.property as EsTreeNode | undefined, Boolean(target.computed)) === "Deno";
  }
  const reflectArgs = isReflectGet(target);
  if (reflectArgs && staticStringValue(reflectArgs[1]) === "Deno") return true;
  if (target.type === "LogicalExpression") {
    return isDenoTarget(target.left as EsTreeNode | undefined) || isDenoTarget(target.right as EsTreeNode | undefined);
  }
  if (target.type === "ConditionalExpression") {
    return (
      isDenoTarget(target.consequent as EsTreeNode | undefined) ||
      isDenoTarget(target.alternate as EsTreeNode | undefined)
    );
  }
  if (target.type === "SequenceExpression") {
    const expressions = target.expressions as EsTreeNode[] | undefined;
    return isDenoTarget(expressions?.[expressions.length - 1]);
  }
  return false;
}

interface ScanState {
  text: string;
  regexes: string[];
  seen: Map<string, number>;
  out: string;
  i: number;
}

function advanceChar(state: ScanState): string {
  return state.text[state.i++];
}

function blankChar(ch: string): string {
  return LINE_TERMINATOR.test(ch) ? ch : " ";
}

function copyComment(state: ScanState): boolean {
  const { text } = state;
  if (text[state.i] !== "/") return false;
  if (text[state.i + 1] === "/") {
    while (state.i < text.length && !LINE_TERMINATOR.test(text[state.i])) state.out += advanceChar(state);
    return true;
  }
  if (text[state.i + 1] === "*") {
    state.out += advanceChar(state) + advanceChar(state);
    while (state.i < text.length && !(text[state.i] === "*" && text[state.i + 1] === "/")) {
      state.out += advanceChar(state);
    }
    if (state.i < text.length) state.out += advanceChar(state) + advanceChar(state);
    return true;
  }
  return false;
}

function blankQuotedString(state: ScanState, quote: string): void {
  state.out += " ";
  advanceChar(state);
  while (state.i < state.text.length && state.text[state.i] !== quote) {
    if (state.text[state.i] === "\\" && state.i + 1 < state.text.length) {
      state.out += " ";
      advanceChar(state);
    }
    state.out += blankChar(advanceChar(state));
  }
  if (state.i < state.text.length) {
    state.out += " ";
    advanceChar(state);
  }
}

function blankTemplateLiteral(state: ScanState): void {
  state.out += " ";
  advanceChar(state);
  while (state.i < state.text.length && state.text[state.i] !== "`") {
    if (state.text[state.i] === "\\" && state.i + 1 < state.text.length) {
      state.out += " ";
      advanceChar(state);
      state.out += blankChar(advanceChar(state));
    } else if (state.text[state.i] === "$" && state.text[state.i + 1] === "{") {
      state.out += advanceChar(state) + advanceChar(state);
      scanSource(state, true);
    } else {
      state.out += blankChar(advanceChar(state));
    }
  }
  if (state.i < state.text.length) {
    state.out += " ";
    advanceChar(state);
  }
}

function consumeRegexLiteral(state: ScanState): boolean {
  if (state.text[state.i] !== "/") return false;
  const regex = state.regexes.find((raw) => state.text.startsWith(raw, state.i));
  if (regex === undefined) return false;
  state.seen.set(regex, (state.seen.get(regex) ?? 0) + 1);
  for (let n = 0; n < regex.length; n++) state.out += blankChar(advanceChar(state));
  return true;
}

function scanSource(state: ScanState, expression = false): void {
  let braces = 0;
  while (state.i < state.text.length) {
    const c = state.text[state.i];
    if (copyComment(state) || consumeRegexLiteral(state)) continue;
    if (c === '"' || c === "'") {
      blankQuotedString(state, c);
      continue;
    }
    if (c === "`") {
      blankTemplateLiteral(state);
      continue;
    }
    state.out += advanceChar(state);
    if (c === "{") braces++;
    else if (c === "}") {
      if (expression && braces === 0) return;
      if (braces > 0) braces--;
    }
  }
}

function countOccurrences(text: string, needle: string): number {
  let hits = 0;
  let from = 0;
  while (from <= text.length) {
    const found = text.indexOf(needle, from);
    if (found === -1) break;
    hits++;
    from = found + 1;
  }
  return hits;
}

function blankStringLiterals(text: string, regexes: string[]): string {
  const expected = new Map<string, number>();
  for (const regex of regexes) expected.set(regex, (expected.get(regex) ?? 0) + 1);
  const state: ScanState = { text, regexes, seen: new Map(), out: "", i: 0 };
  scanSource(state);
  for (const [raw, count] of expected) {
    // Pigeonhole check: every AST regex literal appears at its real offset, so
    // requiring BOTH total raw occurrences === count AND consumed matches === count
    // proves no division expression (before or after the regex) was falsely
    // consumed or canceled against a swallowed regex literal.
    if (countOccurrences(text, raw) !== count || (state.seen.get(raw) ?? 0) !== count) {
      throw new Error("Cannot reconcile AST regex literals with source; inspection is incomplete");
    }
  }
  return state.out;
}

function collectPatternSpawnApis(
  pattern: EsTreeNode | undefined,
  fallbackLine: number,
): { api: string; line: number }[] {
  const inner = pattern?.type === "AssignmentPattern" ? (pattern.left as EsTreeNode | undefined) : pattern;
  if (inner?.type !== "ObjectPattern") return [];
  const results: { api: string; line: number }[] = [];
  for (const prop of (inner.properties as EsTreeNode[] | undefined) ?? []) {
    if (prop.type !== "Property") continue;
    const api = staticPropertyName(prop.key as EsTreeNode | undefined, Boolean(prop.computed), true);
    if (api && SPAWN_API_SET.has(api)) {
      results.push({ api, line: prop.loc?.start.line ?? fallbackLine });
    }
  }
  return results;
}

function collectAstRegexes(ctx: RuleContext, tree: EsTreeProgram): string[] {
  return ctx
    .findAstNodes(tree, "Literal")
    .flatMap((node) => {
      const regex = node.regex as { pattern?: unknown; flags?: unknown } | undefined;
      return typeof regex?.pattern === "string" && typeof regex.flags === "string"
        ? [`/${regex.pattern}/${regex.flags}`]
        : [];
    })
    .sort((a, b) => b.length - a.length);
}

function reportMemberAndReflectSpawns(
  ctx: RuleContext,
  tree: EsTreeProgram,
  reportOnce: (line: number, api: string) => void,
): void {
  for (const node of ctx.findAstNodes(tree, "MemberExpression")) {
    if (!isDenoTarget(node.object as EsTreeNode | undefined)) continue;
    const api = staticPropertyName(node.property as EsTreeNode | undefined, Boolean(node.computed));
    if (api && SPAWN_API_SET.has(api)) reportOnce(node.loc?.start.line ?? 1, api);
  }
  for (const node of ctx.findAstNodes(tree, "CallExpression")) {
    const args = isReflectGet(node);
    if (!args || !isDenoTarget(args[0])) continue;
    const api = staticStringValue(args[1]);
    if (api && SPAWN_API_SET.has(api)) reportOnce(node.loc?.start.line ?? 1, api);
  }
}

function reportDestructuredSpawns(
  ctx: RuleContext,
  tree: EsTreeProgram,
  reportOnce: (line: number, api: string) => void,
): void {
  for (const [nodeType, patternKey, targetKey] of [
    ["VariableDeclarator", "id", "init"],
    ["AssignmentExpression", "left", "right"],
    ["AssignmentPattern", "left", "right"],
  ] as const) {
    for (const node of ctx.findAstNodes(tree, nodeType)) {
      if (!isDenoTarget(node[targetKey] as EsTreeNode | undefined)) continue;
      for (const hit of collectPatternSpawnApis(
        node[patternKey] as EsTreeNode | undefined,
        node.loc?.start.line ?? 1,
      )) {
        reportOnce(hit.line, hit.api);
      }
    }
  }
  // Catch nested destructuring such as `{ Deno: { Command } } = globalThis`.
  for (const pattern of ctx.findAstNodes(tree, "ObjectPattern")) {
    for (const prop of (pattern.properties as EsTreeNode[] | undefined) ?? []) {
      if (prop.type !== "Property") continue;
      if (staticPropertyName(prop.key as EsTreeNode | undefined, Boolean(prop.computed), true) !== "Deno") continue;
      for (const hit of collectPatternSpawnApis(
        prop.value as EsTreeNode | undefined,
        prop.loc?.start.line ?? pattern.loc?.start.line ?? 1,
      )) {
        reportOnce(hit.line, hit.api);
      }
    }
  }
}

async function checkGeneratedHookTemplate(ctx: RuleContext, file: string): Promise<void> {
  const text = await ctx.readFile(file);
  const tree = await ctx.ast(file, "typescript");
  const reported = new Set<string>();
  const reportOnce = (line: number, api: string) => {
    const key = `${line}:${api}`;
    if (reported.has(key)) return;
    reported.add(key);
    reportDenoSpawn(ctx, file, line, api);
  };

  // Scan code and comments (including inside `${...}` and after regexes) with
  // string literals and template quasis blanked.
  const lines = blankStringLiterals(text, collectAstRegexes(ctx, tree)).split(/\r\n?|[\n\u2028\u2029]/u);
  for (let idx = 0; idx < lines.length; idx++) {
    const match = DENO_SPAWN.exec(lines[idx]);
    if (match) reportOnce(idx + 1, match[1]);
  }
  reportMemberAndReflectSpawns(ctx, tree, reportOnce);
  reportDestructuredSpawns(ctx, tree, reportOnce);
}

async function checkDenoSpawns(ctx: RuleContext, file: string): Promise<void> {
  if (file === GENERATED_HOOK_TEMPLATE) {
    await checkGeneratedHookTemplate(ctx, file);
    return;
  }
  for (const m of await ctx.grep(file, DENO_SPAWN)) {
    const match = DENO_SPAWN.exec(m.content);
    if (match) reportDenoSpawn(ctx, m.file, m.line, match[1]);
  }
}

async function checkDenoSourceFile(ctx: RuleContext, file: string): Promise<void> {
  if (!isExecSeam(file)) await checkDenoSpawns(ctx, file);
  if (!PRODUCT_SOURCE.test(file)) {
    for (const m of await ctx.grep(file, SHELL_TRUE)) {
      ctx.report.violation({
        message: "shell: true is not allowed",
        file: m.file,
        line: m.line,
        fix: "Pass an argv array to Deno.Command; never spawn a shell interpreter",
      });
    }
  }
  for (const m of await ctx.grep(file, SHELL_EXECUTABLE)) {
    ctx.report.violation({
      message: "Deno shell-equivalent spawn is not allowed",
      file: m.file,
      line: m.line,
      fix: "Pass an argv array to Deno.Command; never spawn a shell interpreter",
    });
  }
}

function isExecSeam(file: string): boolean {
  return EXEC_SEAMS.includes(file);
}

export default {
  rules: {
    "child-process-only-in-exec": {
      description: "Only src/exec.ts may import node:child_process",
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          if (!PRODUCT_SOURCE.test(file)) continue;
          if (isExecSeam(file)) continue;
          for (const m of await ctx.grep(file, CHILD_PROCESS)) {
            ctx.report.violation({
              message: "child_process imported outside src/exec.ts",
              file: m.file,
              line: m.line,
              fix: "Call the spawn helper exported by src/exec.ts instead",
            });
          }
        }
      },
    },
    "no-shell-true": {
      description: "No process is spawned with shell: true",
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          if (!PRODUCT_SOURCE.test(file)) continue;
          for (const m of await ctx.grep(file, SHELL_TRUE)) {
            ctx.report.violation({
              message: "shell: true is not allowed",
              file: m.file,
              line: m.line,
              fix: "Pass an argv array and spawn with shell: false",
            });
          }
        }
      },
    },
    "deno-exec-boundary": {
      description: "Deno spawns go through the exec seam, without a shell or a blanket permission grant",
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          const source = SOURCE.test(file) && DENO_SOURCE.test(file);
          if (source) await checkDenoSourceFile(ctx, file);
          if (DENO_ROOT.test(file)) {
            for (const m of await ctx.grep(file, CHILD_PROCESS)) {
              ctx.report.violation({
                message: "node:child_process is not a Deno spawn API",
                file: m.file,
                line: m.line,
                fix: "Use Deno.Command through the runtime's exec.ts instead",
              });
            }
          }
          // The permission and launch profile is an effective runtime input: a
          // blanket grant would widen every reviewed boundary at once.
          if (!DENO_ROOT.test(file) && !DENO_CONFIG.test(file)) continue;
          // The Deno configuration inputs are JSON by definition; in the
          // operational root only source and JSON files carry a permission.
          if (!DENO_CONFIG.test(file) && !source && !/\.jsonc?$/u.test(file)) continue;
          for (const m of await ctx.grep(file, BLANKET_PERMISSION)) {
            if (FLAG_DECLARATION.test(m.content)) continue;
            ctx.report.violation({
              message: "Deno blanket permission grant is not allowed",
              file: m.file,
              line: m.line,
              fix: "Use the reviewed explicit permission profile; ADR 0016 forbids -A and --allow-all",
            });
          }
        }
      },
    },
  },
} satisfies RuleSet;
