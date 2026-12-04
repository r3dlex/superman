/// <reference path="../rules.d.ts" />

// One exec-seam definition: the runtime's exec module, one per runtime. The
// product's seam is `src/exec.ts` (ADR 0016); the operational Deno root's seam
// is `.superman/deno-bootstrap/exec.ts`.
const EXEC_SEAMS = ["src/exec.ts", ".superman/deno-bootstrap/exec.ts"];
// The Node-side rules keep exactly the scope they had at HEAD: the `src/`
// sources. The ADR's declared scope is wider, so the filter has to be the
// source files under `src/`, not merely the paths that begin with `src/`.
const NODE_SOURCE = /^(?:src\/).*\.[cm]?[jt]sx?$/u;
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
// Decision 56: `src/templates/runtime.ts` renders the generated hook body as
// string literals naming `Deno.Command`. That file alone is checked via the
// TypeScript AST (`MemberExpression` + comments) so string literals do not
// false-positive while executable code, `${...}` template expressions,
// comments, `SHELL_EXECUTABLE` and every other `src/` file are checked strictly.
const GENERATED_HOOK_TEMPLATE = "src/templates/runtime.ts";
const SPAWN_APIS = new Set(["Command", "run", "spawn"]);

function memberSpawnApi(node: EsTreeNode): string | undefined {
  const object = node.object as EsTreeNode | undefined;
  const property = node.property as EsTreeNode | undefined;
  if (object?.type !== "Identifier" || object.name !== "Deno" || !property) return undefined;
  if (!node.computed && property.type === "Identifier" && SPAWN_APIS.has(String(property.name))) {
    return String(property.name);
  }
  if (node.computed && property.type === "Literal" && SPAWN_APIS.has(String(property.value))) {
    return String(property.value);
  }
  return undefined;
}

async function checkGeneratedHookTemplate(ctx: RuleContext, file: string): Promise<void> {
  const tree = await ctx.ast(file, "typescript", { comments: true });
  for (const node of ctx.findAstNodes(tree, "MemberExpression")) {
    const api = memberSpawnApi(node);
    if (!api) continue;
    ctx.report.violation({
      message: `Deno.${api} outside the exec seam`,
      file,
      line: node.loc?.start.line ?? 1,
      fix: "Call the spawn helper exported by the runtime's exec.ts instead",
    });
  }
  for (const comment of tree.comments ?? []) {
    const match = DENO_SPAWN.exec(comment.value);
    if (!match) continue;
    ctx.report.violation({
      message: `Deno.${match[1]} outside the exec seam`,
      file,
      line: comment.loc.start.line,
      fix: "Call the spawn helper exported by the runtime's exec.ts instead",
    });
  }
}

async function checkDenoSpawns(ctx: RuleContext, file: string): Promise<void> {
  if (file === GENERATED_HOOK_TEMPLATE) {
    await checkGeneratedHookTemplate(ctx, file);
    return;
  }
  for (const m of await ctx.grep(file, DENO_SPAWN)) {
    const match = DENO_SPAWN.exec(m.content);
    if (!match) continue;
    ctx.report.violation({
      message: `Deno.${match[1]} outside the exec seam`,
      file: m.file,
      line: m.line,
      fix: "Call the spawn helper exported by the runtime's exec.ts instead",
    });
  }
}

async function checkDenoSourceFile(ctx: RuleContext, file: string): Promise<void> {
  if (!isExecSeam(file)) await checkDenoSpawns(ctx, file);
  if (!NODE_SOURCE.test(file)) {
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

// ADR 0016: `Deno.Command` is the sole Deno spawn API and it belongs to the
// runtime's exec seam. No shell, no `node:child_process` bypass and no blanket
// permission grant.
const DENO_SPAWN = /\bDeno\.(Command|run|spawn)\b/u;
// A shell interpreter as the spawned executable, which covers the `sh -c`,
// `bash -c` and `cmd /c` command-string forms.
const SHELL_EXECUTABLE =
  /\bDeno\.(?:Command|run|spawn)\([^)]*["'](?:[^"']*\/)?(?:sh|bash|zsh|dash|ksh|cmd)(?:\.exe)?["']/u;
const BLANKET_PERMISSION = /(?:--allow-all\b|(?<![\w-])-A(?![\w-]))/u;
// A literal that holds only the flag names it; it does not grant it.
const FLAG_DECLARATION = /\[\s*["'](?:--allow-all|-A)["']\s*\]|[:=]\s*["'](?:--allow-all|-A)["']\s*[,;}]/u;

function isExecSeam(file: string): boolean {
  return EXEC_SEAMS.includes(file);
}

export default {
  rules: {
    "child-process-only-in-exec": {
      description: "Only src/exec.ts may import node:child_process",
      async check(ctx) {
        for (const file of ctx.scopedFiles) {
          if (!NODE_SOURCE.test(file)) continue;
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
          if (!NODE_SOURCE.test(file)) continue;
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
