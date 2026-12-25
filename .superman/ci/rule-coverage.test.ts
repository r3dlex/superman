import assert from "node:assert/strict";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";

const ruleFiles = {
  "GEN-001": "GEN-001-adr-source.rules.ts",
  "SUP-001": "SUP-001-zero-runtime-deps.rules.ts",
  "SUP-002": "SUP-002-exec-boundary.rules.ts",
  "SUP-003": "SUP-003-no-sh-py.rules.ts",
  "SUP-004": "SUP-004-skill-size.rules.ts",
  "SUP-005": "SUP-005-no-inline-suppression.rules.ts",
  "SUP-006": "SUP-006-tsrs-typecheck.rules.ts",
  "SUP-007": "SUP-007-no-trivy-ignore.rules.ts",
  "SUP-008": "SUP-008-tests-through-superman.rules.ts",
  "SUP-009": "SUP-009-no-sensitive-knowledge.rules.ts",
  "SUP-010": "SUP-010-per-runner-pnpm-install.rules.ts",
  "SUP-011": "SUP-011-no-prose-comments.rules.ts",
} as const;
type Adr = keyof typeof ruleFiles;
type Language = "typescript" | "javascript";

interface Finding {
  message: string;
  file?: string;
  line?: number;
  fix?: string;
}

interface LiteralFixture {
  regex?: { pattern?: unknown; flags?: unknown };
  value?: unknown;
}

interface AstNodeFixture {
  type: string;
  loc?: { start: { line: number; column: number }; [key: string]: unknown };
  [key: string]: unknown;
}

interface AstFixture {
  language: Language;
  literals: LiteralFixture[];
  nodes?: Record<string, AstNodeFixture[]>;
  error?: string;
}

interface ExternalContext {
  scopedFiles: string[];
  readFile(file: string): Promise<string>;
  readJSON(file: string): Promise<unknown>;
  readYAML(file: string): Promise<{ frontmatter: Record<string, unknown> | null; content?: unknown }>;
  glob(pattern: string): Promise<string[]>;
  grep(file: string, pattern: RegExp): Promise<{ file: string; line: number; column: number; content: string }[]>;
  ast(file: string, language: Language): Promise<AstFixture>;
  findAstNodes(tree: AstFixture, type: string): (LiteralFixture | AstNodeFixture)[];
  report: { violation(finding: Finding): void };
}

interface ExternalRuleSet {
  rules: Record<string, { check(ctx: ExternalContext): Promise<void> }>;
}

interface CheckOptions {
  scopedFiles?: string[];
  frontmatter?: Record<string, Record<string, unknown> | null>;
  yamlContent?: Record<string, unknown>;
  ast?: Record<string, AstFixture>;
}

function fixture(t: TestContext, initial: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "superman-rule-callback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new Set<string>();
  function write(file: string, text: string) {
    files.add(file);
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  }
  for (const [file, text] of Object.entries(initial)) write(file, text);
  const runRule = async (adr: Adr, rule: string, options: CheckOptions = {}): Promise<Finding[]> => {
    const url = pathToFileURL(resolve(import.meta.dirname, "../../.archgate/adrs", ruleFiles[adr]));
    const loaded: { default: ExternalRuleSet } = await import(url.href);
    const definition = loaded.default.rules[rule];
    assert.ok(definition, `${adr}/${rule} must be an exported rule`);
    const violations: Finding[] = [];
    const ctx: ExternalContext = {
      scopedFiles: options.scopedFiles ?? [...files],
      async readFile(file) {
        return readFileSync(join(root, file), "utf8");
      },
      async readJSON(file) {
        return JSON.parse(await ctx.readFile(file));
      },
      async readYAML(file) {
        if (options.yamlContent && Object.hasOwn(options.yamlContent, file))
          return { frontmatter: null, content: options.yamlContent[file] };
        assert.ok(options.frontmatter && Object.hasOwn(options.frontmatter, file), `Unplanned YAML read: ${file}`);
        return { frontmatter: options.frontmatter[file] };
      },
      async glob(pattern) {
        return globSync(pattern, { cwd: root }).sort();
      },
      async grep(file, pattern) {
        return (await ctx.readFile(file)).split(/\r?\n/u).flatMap((content, index) => {
          const match = new RegExp(pattern.source, pattern.flags).exec(content);
          return match ? [{ file, line: index + 1, column: match.index + 1, content }] : [];
        });
      },
      async ast(file, language) {
        const tree = options.ast?.[file];
        assert.ok(tree, `Unplanned AST read: ${file}`);
        assert.equal(language, tree.language, `Parser language for ${file}`);
        if (tree.error) throw new Error(tree.error);
        return {
          ...tree,
          literals: tree.literals.map((literal) => ({ type: "Literal", ...literal })),
        };
      },
      findAstNodes(tree, type) {
        if (type === "Literal") return tree.literals;
        return tree.nodes?.[type] ?? [];
      },
      report: {
        violation: (finding) => violations.push(finding),
      },
    };
    await definition.check(ctx);
    return violations;
  };
  return {
    write,
    check: runRule,
  };
}

function diagnostics(findings: Finding[]) {
  return findings.map(({ message, file, line }) => ({ message, file, line }));
}

function assertSuppressions(findings: Finding[], file: string, lines: (number | number[])[]) {
  assert.deepEqual(
    findings.map((finding) => finding.message),
    lines.map((line) => {
      const location = Array.isArray(line) ? `one of ${line.map((n) => `${file}:${n}`).join(", ")}` : `${file}:${line}`;
      return `Inline suppression is forbidden at ${location}`;
    }),
  );
  for (const finding of findings) {
    assert.equal(Object.hasOwn(finding, "file"), false, "SUP-005 must not be suppressible by file directives");
    assert.equal(Object.hasOwn(finding, "line"), false);
    assert.match(finding.fix ?? "", /Remove the directive/u);
  }
}

function inlineFixture(t: TestContext) {
  const repo = fixture(t);
  return async (file: string, text: string, ast: AstFixture = { language: "typescript", literals: [] }) => {
    repo.write(file, text);
    return repo.check("SUP-005", "no-inline-suppression", { scopedFiles: [file], ast: { [file]: ast } });
  };
}

test("GEN-001 accepts existing source decisions with and without CRLF frontmatter", async (t) => {
  const target = "docs/adr/0002-two-adr-tiers.md";
  const repo = fixture(t, {
    [target]: "# Decision\n",
    ".archgate/adrs/with-frontmatter.md": `---\r\nid: GEN-001\r\n---\r\n\r\nSource: ${target}\r\n\r\nBody\r\n`,
    ".archgate/adrs/without-frontmatter.md": `\n  Source: ${target}  \nBody\n`,
  });
  assert.deepEqual(
    await repo.check("GEN-001", "source-link", {
      scopedFiles: [".archgate/adrs/with-frontmatter.md", ".archgate/adrs/without-frontmatter.md"],
    }),
    [],
  );
});

test("GEN-001 distinguishes missing or malformed first lines from dangling links", async (t) => {
  const repo = fixture(t, {
    "empty.md": "---\nid: GEN-001\n---\n\n",
    "late.md": "# Context\nSource: docs/adr/0002-two-adr-tiers.md\n",
    "malformed.md": "Source: ../docs/adr/0002-two-adr-tiers.md\n",
    "dangling.md": "Source: docs/adr/9999-missing.md\n",
  });
  const findings = await repo.check("GEN-001", "source-link");
  assert.deepEqual(
    findings.map((finding) => finding.file),
    ["empty.md", "late.md", "malformed.md", "dangling.md"],
  );
  for (const finding of findings.slice(0, 3)) {
    assert.equal(finding.message, "First body line must be `Source: docs/adr/NNNN-slug.md`");
    assert.match(finding.fix ?? "", /right below the frontmatter/u);
  }
  assert.equal(findings[3].message, "Source points to a missing file: docs/adr/9999-missing.md");
  assert.match(findings[3].fix ?? "", /Create the docs\/adr decision first/u);
  assert.deepEqual(await repo.check("GEN-001", "source-link", { scopedFiles: [] }), []);
});

test("file and JSON boundary errors propagate rather than becoming clean rule verdicts", async (t) => {
  const repo = fixture(t, { "package.json": "{broken" });
  await assert.rejects(repo.check("GEN-001", "source-link", { scopedFiles: ["missing.md"] }), { code: "ENOENT" });
  await assert.rejects(repo.check("SUP-001", "no-runtime-deps"), SyntaxError);
});

test("SUP-001 permits absent or empty runtime fields and skips an out-of-scope package", async (t) => {
  const repo = fixture(t);
  assert.deepEqual(await repo.check("SUP-001", "no-runtime-deps"), []);
  for (const pkg of [
    { devDependencies: { tsrs: "0.20.1-ts7.1.0-beta" } },
    { dependencies: {}, optionalDependencies: {}, peerDependencies: {} },
  ]) {
    repo.write("package.json", JSON.stringify(pkg));
    assert.deepEqual(await repo.check("SUP-001", "no-runtime-deps"), []);
  }
  repo.write("package.json", "not JSON");
  assert.deepEqual(await repo.check("SUP-001", "no-runtime-deps", { scopedFiles: ["README.md"] }), []);
});

test("SUP-001 reports every runtime dependency and invalid field value", async (t) => {
  const repo = fixture(t, {
    "package.json": JSON.stringify({
      dependencies: { first: "1.0.0", second: "2.0.0" },
      optionalDependencies: null,
      peerDependencies: "latest",
    }),
  });
  const findings = await repo.check("SUP-001", "no-runtime-deps");
  assert.deepEqual(
    findings.map((finding) => finding.message),
    [
      'Runtime dependency "first" in dependencies',
      'Runtime dependency "second" in dependencies',
      'Runtime dependency "<invalid>" in optionalDependencies',
      'Runtime dependency "<invalid>" in peerDependencies',
    ],
  );
  for (const finding of findings) {
    assert.equal(finding.file, "package.json");
    assert.match(finding.fix ?? "", /node: built-in/u);
  }
});

test("SUP-001 reports a third-party import in the Deno graph and src/ while leaving out-of-scope trees alone", async (t) => {
  const repo = fixture(t, {
    ".superman/deno-bootstrap/cli.ts": 'import chalk from "npm:chalk@5.3.0";\nexport const label = chalk;\n',
    ".superman/deno-bootstrap/local.ts":
      'import { readFile } from "node:fs/promises";\nexport const label = readFile;\n',
    "src/cli.ts": 'import chalk from "npm:chalk@5.3.0";\nexport const label = chalk;\n',
    "src/local.ts": 'import { readFile } from "node:fs/promises";\nexport const label = readFile;\n',
    "docs/example.ts": 'import chalk from "npm:chalk@5.3.0";\nexport const label = chalk;\n',
  });
  const findings = await repo.check("SUP-001", "no-deno-runtime-deps");
  assert.deepEqual(diagnostics(findings), [
    {
      message: "Third-party runtime import in the Deno runtime graph",
      file: ".superman/deno-bootstrap/cli.ts",
      line: 1,
    },
    {
      message: "Third-party runtime import in the Deno runtime graph",
      file: "src/cli.ts",
      line: 1,
    },
  ]);
  assert.match(findings[0].fix ?? "", /ADR 0016 allows no npm, JSR or HTTP runtime dependency/u);
});

test("SUP-001 reports an import map alias that resolves to a third-party runtime dependency", async (t) => {
  const repo = fixture(t, {
    "import_map.json": JSON.stringify({ compilerOptions: {} }),
    "deno.json": JSON.stringify({
      imports: { chalk: "npm:chalk@5.3.0", bare: "chalk", notAString: 42 },
      scopes: { "./vendor/": { scoped: "npm:chalk@5.3.0" } },
    }),
  });
  const findings = await repo.check("SUP-001", "no-deno-runtime-deps");
  assert.deepEqual(
    findings.map((finding) => finding.message),
    [
      'Import map alias "chalk" resolves to the third-party runtime dependency "npm:chalk@5.3.0"',
      'Import map alias "scoped" resolves to the third-party runtime dependency "npm:chalk@5.3.0"',
    ],
  );
  assert.ok(findings.every((finding) => finding.file === "deno.json" && finding.line === undefined));
});

test("SUP-001 follows a local import map alias to the third-party import it reaches", async (t) => {
  const repo = fixture(t, {
    "deno.json": JSON.stringify({ imports: { chalk: "./vendor/chalk.ts" } }),
    "vendor/chalk.ts": 'import { value } from "./deep.ts";\nexport default value;\n',
    "vendor/deep.ts": 'import chalk from "npm:chalk@5.3.0";\nexport const value = chalk;\n',
  });
  const findings = await repo.check("SUP-001", "no-deno-runtime-deps");
  assert.deepEqual(diagnostics(findings), [
    {
      message:
        'Import map alias "chalk" resolves to "./vendor/chalk.ts", whose import graph reaches a third-party runtime dependency',
      file: "vendor/deep.ts",
      line: 1,
    },
  ]);
});

test("SUP-001 reads a Deno configuration with comments, trailing commas and escapes", async (t) => {
  const repo = fixture(t, {
    "deno.jsonc": [
      "{",
      "  // A line comment.",
      "  /* A block comment. */",
      '  "imports": {',
      '    "escaped": "./vendor/a\\\\b.ts",',
      "  },",
      "}",
      "// A trailing comment",
    ].join("\n"),
  });
  assert.deepEqual(await repo.check("SUP-001", "no-deno-runtime-deps"), []);
});

test("SUP-001 refuses a Deno configuration that is not an object", async (t) => {
  for (const content of ["null", '"text"', "[]"]) {
    const repo = fixture(t, { "deno.json": content });
    await assert.rejects(repo.check("SUP-001", "no-deno-runtime-deps"), {
      message: "Deno configuration is not an object: deno.json",
    });
  }
});

test("SUP-001 refuses a Deno configuration whose comment or string is unterminated", async (t) => {
  const comment = fixture(t, { "deno.jsonc": '{ "imports": { /* unterminated\n' });
  await assert.rejects(comment.check("SUP-001", "no-deno-runtime-deps"), {
    message: "Unterminated Deno configuration comment",
  });
  const truncated = fixture(t, { "deno.jsonc": '{ "imports": { "a": "b\\' });
  await assert.rejects(truncated.check("SUP-001", "no-deno-runtime-deps"), SyntaxError);
});

test("SUP-001 resolves a local alias against the configuration that declares it", async (t) => {
  const repo = fixture(t, {
    ".superman/deno-bootstrap/deno.json": JSON.stringify({
      imports: { parent: "../vendor/chalk.ts", doubled: ".//./vendor/chalk.ts" },
    }),
    ".superman/vendor/chalk.ts": 'import chalk from "npm:chalk@5.3.0";\nexport default chalk;\n',
  });
  const findings = await repo.check("SUP-001", "no-deno-runtime-deps");
  assert.deepEqual(diagnostics(findings), [
    {
      message:
        'Import map alias "parent" resolves to "../vendor/chalk.ts", whose import graph reaches a third-party runtime dependency',
      file: ".superman/vendor/chalk.ts",
      line: 1,
    },
  ]);
});

test("SUP-001 stops an import graph walk that leaves the repository", async (t) => {
  const repo = fixture(t, {
    "deno.json": JSON.stringify({ imports: { entry: "./a.ts", parent: "../outside.ts" } }),
    "a.ts": 'import { b } from "../b.ts";\nexport const a = b;\n',
  });
  assert.deepEqual(await repo.check("SUP-001", "no-deno-runtime-deps"), []);
});

test("SUP-001 stops the import graph walk at a repeated file and at the depth limit", async (t) => {
  const cycle = fixture(t, {
    "deno.json": JSON.stringify({ imports: { entry: "./vendor/a.ts" } }),
    "vendor/a.ts": 'import { b } from "./b.ts";\nexport const a = b;\n',
    "vendor/b.ts": 'import { a } from "./a.ts";\nexport const b = a;\n',
  });
  assert.deepEqual(await cycle.check("SUP-001", "no-deno-runtime-deps"), []);
  const deep = fixture(t, {
    "deno.json": JSON.stringify({ imports: { entry: "./vendor/0.ts" } }),
    ...Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => [
        `vendor/${index}.ts`,
        index < 9
          ? `import { v } from "./${index + 1}.ts";\nexport const v = ${index};\n`
          : 'import chalk from "npm:chalk@5.3.0";\nexport const v = chalk;\n',
      ]),
    ),
  });
  assert.deepEqual(await deep.check("SUP-001", "no-deno-runtime-deps"), []);
});

test("SUP-002 catches static, require and dynamic child-process imports except in exec.ts", async (t) => {
  const imports = [
    'import { spawn } from "node:child_process";',
    "export { spawn } from 'child_process';",
    'const child = require("child_process");',
    "const nodeChild = require( 'node:child_process' );",
    'const dynamic = await import("node:child_process");',
    "const bareDynamic = import( 'child_process' );",
  ];
  const repo = fixture(t, {
    "src/exec.ts": `${imports.join("\n")}\n`,
    "src/unsafe.ts": `${imports.join("\n")}\n`,
    "src/safe.ts": 'import { readFile } from "node:fs";\nconst label = "child_process";\n',
  });
  const findings = await repo.check("SUP-002", "child-process-only-in-exec");
  assert.deepEqual(
    findings.map(({ file, line }) => [file, line]),
    imports.map((_, i) => ["src/unsafe.ts", i + 1]),
  );
  for (const finding of findings) {
    assert.equal(finding.message, "child_process imported outside src/exec.ts");
    assert.match(finding.fix ?? "", /spawn helper/u);
  }
});

test("SUP-002 forbids shell true even within the approved exec boundary", async (t) => {
  const repo = fixture(t, {
    "src/exec.ts": "spawn(cmd, args, { shell: true });\nspawn(cmd, args, { shell: false });\n",
    "src/other.ts": "const opts = { shell : true };\nconst safe = { shell: trueish, noshell: true };\n",
  });
  assert.deepEqual(diagnostics(await repo.check("SUP-002", "no-shell-true")), [
    { file: "src/exec.ts", line: 1, message: "shell: true is not allowed" },
    { file: "src/other.ts", line: 1, message: "shell: true is not allowed" },
  ]);
});

test("SUP-002 reports a Deno spawn outside the exec seam and permits the seam itself", async (t) => {
  const repo = fixture(t, {
    ".superman/deno-bootstrap/tool.ts": 'const child = new Deno.Command("git", { args: ["status"] });\n',
    ".superman/deno-bootstrap/exec.ts": 'const child = new Deno.Command("git", { args: ["status"] });\n',
    ".superman/deno-bootstrap/legacy.ts": 'const result = Deno.run({ cmd: ["git", "status"] });\n',
  });
  const findings = await repo.check("SUP-002", "deno-exec-boundary");
  assert.deepEqual(diagnostics(findings), [
    { message: "Deno.Command outside the exec seam", file: ".superman/deno-bootstrap/tool.ts", line: 1 },
    { message: "Deno.run outside the exec seam", file: ".superman/deno-bootstrap/legacy.ts", line: 1 },
  ]);
  assert.ok(findings.every((finding) => finding.fix?.includes("spawn helper")));
});

test("SUP-002 reports a shell spawn, a node:child_process import and a blanket permission grant", async (t) => {
  const repo = fixture(t, {
    ".superman/deno-bootstrap/exec.ts": 'const child = new Deno.Command("sh", { args: ["-c", "git status"] });\n',
    ".superman/deno-bootstrap/bypass.ts": 'import { spawnSync } from "node:child_process";\n',
    ".superman/deno-bootstrap/flags.ts": 'export const DENO_FLAGS = ["-A"];\n',
    ".superman/deno-bootstrap/notes.txt": "plain text\n",
    ".superman/deno-bootstrap/data.json": '{ "args": "deno run -A src/cli.ts" }\n',
    "deno.json": JSON.stringify({ tasks: { build: "deno compile --allow-all src/cli.ts" } }),
  });
  const findings = await repo.check("SUP-002", "deno-exec-boundary");
  assert.deepEqual(diagnostics(findings), [
    {
      message: "Deno shell-equivalent spawn is not allowed",
      file: ".superman/deno-bootstrap/exec.ts",
      line: 1,
    },
    {
      message: "node:child_process is not a Deno spawn API",
      file: ".superman/deno-bootstrap/bypass.ts",
      line: 1,
    },
    {
      message: "Deno blanket permission grant is not allowed",
      file: ".superman/deno-bootstrap/data.json",
      line: 1,
    },
    { message: "Deno blanket permission grant is not allowed", file: "deno.json", line: 1 },
  ]);
});

function buildCandidateExplosion(depth: number): AstNodeFixture {
  let node: AstNodeFixture = { type: "Literal", value: "x" };
  for (let i = 0; i < depth; i++) {
    node = {
      type: "BinaryExpression",
      operator: "+",
      left: node,
      right: {
        type: "ConditionalExpression",
        consequent: { type: "Literal", value: "a" },
        alternate: { type: "Literal", value: "b" },
      },
    };
  }
  return node;
}

function reflectGetGlobalDeno(loc?: { start: { line: number; column: number } }): AstNodeFixture {
  return {
    type: "CallExpression",
    callee: {
      type: "MemberExpression",
      computed: false,
      object: { type: "Identifier", name: "Reflect" },
      property: { type: "Identifier", name: "get" },
    },
    arguments: [
      { type: "Identifier", name: "globalThis" },
      { type: "Literal", value: "Deno" },
    ],
    ...(loc ? { loc } : {}),
  };
}

async function checkRuntimeAst(t: TestContext, nodes: Record<string, AstNodeFixture[]>) {
  const repo = fixture(t, { "src/templates/runtime.ts": "export const ok = 1;\n" });
  return diagnostics(
    await repo.check("SUP-002", "deno-exec-boundary", {
      ast: { "src/templates/runtime.ts": { language: "typescript", literals: [], nodes } },
    }),
  );
}

const SUP002_MEMBER_AND_REFLECT_NODES: Record<string, AstNodeFixture[]> = {
  MemberExpression: [
    {
      type: "MemberExpression",
      computed: false,
      object: { type: "Identifier", name: "console" },
      property: { type: "Identifier", name: "log" },
    },
    {
      type: "MemberExpression",
      computed: false,
      object: { type: "TSNonNullExpression", expression: { type: "Identifier", name: "Deno" } },
      property: { type: "Identifier", name: "Command" },
      loc: { start: { line: 1, column: 0 } },
    },
    {
      type: "MemberExpression",
      computed: true,
      object: {
        type: "LogicalExpression",
        left: { type: "ObjectExpression" },
        right: {
          type: "MemberExpression",
          computed: false,
          object: { type: "TSAsExpression", expression: { type: "Identifier", name: "globalThis" } },
          property: { type: "Identifier", name: "Deno" },
        },
      },
      property: {
        type: "BinaryExpression",
        operator: "+",
        left: { type: "Literal", value: "r" },
        right: { type: "Literal", value: "un" },
      },
      loc: { start: { line: 2, column: 0 } },
    },
    {
      type: "MemberExpression",
      computed: true,
      object: {
        type: "ConditionalExpression",
        consequent: { type: "Identifier", name: "other" },
        alternate: {
          type: "SequenceExpression",
          expressions: [
            { type: "Literal", value: 0 },
            { type: "Identifier", name: "Deno" },
          ],
        },
      },
      property: {
        type: "TemplateLiteral",
        expressions: [{ type: "AssignmentExpression", right: { type: "Literal", value: "spawn" } }],
        quasis: [{ value: { raw: "" } }, { value: { cooked: "", raw: "" } }],
      },
      loc: { start: { line: 3, column: 0 } },
    },
    {
      type: "MemberExpression",
      computed: true,
      object: { type: "AssignmentExpression", right: { type: "Identifier", name: "Deno" } },
      property: {
        type: "SequenceExpression",
        expressions: [
          { type: "Literal", value: 0 },
          { type: "AwaitExpression", argument: { type: "Literal", value: "Command" } },
        ],
      },
      loc: { start: { line: 4, column: 0 } },
    },
    {
      type: "MemberExpression",
      computed: true,
      object: {
        type: "AwaitExpression",
        argument: { type: "TSTypeAssertion", expression: { type: "Identifier", name: "Deno" } },
      },
      property: {
        type: "ConditionalExpression",
        consequent: { type: "Literal", value: "run" },
        alternate: { type: "Literal", value: "" },
      },
      loc: { start: { line: 5, column: 0 } },
    },
    {
      type: "MemberExpression",
      computed: true,
      object: { type: "TSSatisfiesExpression", expression: { type: "Identifier", name: "Deno" } },
      property: {
        type: "LogicalExpression",
        left: { type: "Literal", value: "" },
        right: { type: "Literal", value: "spawn" },
      },
      loc: { start: { line: 6, column: 0 } },
    },
    {
      type: "MemberExpression",
      computed: true,
      object: { type: "Identifier", name: "Deno" },
      property: {
        type: "TemplateLiteral",
        expressions: [{ type: "Identifier", name: "dynamic" }],
        quasis: [{ value: { cooked: "", raw: "" } }, { value: { cooked: "", raw: "" } }],
      },
    },
    {
      type: "MemberExpression",
      computed: true,
      object: { type: "Identifier", name: "Deno" },
      property: { type: "TemplateLiteral", quasis: [{ value: {} }] },
    },
    {
      type: "MemberExpression",
      computed: false,
      object: { type: "Identifier", name: "Deno" },
      property: { type: "Literal", value: "ignored" },
    },
    {
      type: "MemberExpression",
      computed: false,
      object: undefined,
      property: undefined,
    },
  ],
  CallExpression: [
    {
      type: "CallExpression",
      callee: {
        type: "MemberExpression",
        computed: false,
        object: {
          type: "MemberExpression",
          computed: false,
          object: { type: "Identifier", name: "globalThis" },
          property: { type: "Identifier", name: "Reflect" },
        },
        property: { type: "Identifier", name: "get" },
      },
      arguments: [reflectGetGlobalDeno(), { type: "Literal", value: "Command" }],
      loc: { start: { line: 7, column: 0 } },
    },
    {
      type: "CallExpression",
      callee: {
        type: "MemberExpression",
        computed: false,
        object: { type: "Identifier", name: "Reflect" },
        property: { type: "Identifier", name: "has" },
      },
      arguments: [
        { type: "Identifier", name: "Deno" },
        { type: "Literal", value: "Command" },
      ],
    },
    { type: "CallExpression", callee: { type: "Identifier", name: "other" }, arguments: [] },
  ],
};

test("SUP-002 splits shell: true ownership between src/ and deno-bootstrap and enforces Deno exec boundary across src/", async (t) => {
  const ownership = fixture(t, {
    "src/app.ts": 'import { spawn } from "node:child_process";\nconst options = { shell: true };\n',
    "src/exec.ts": 'import { spawnSync } from "node:child_process";\nexport const fn = spawnSync;\n',
    "src/blanket.ts":
      'export const args = ["run", "-A", "cli.ts"];\nexport const all = "deno run --allow-all cli.ts";\n',
    "src/flags.ts": 'export const DENO_FLAGS = ["-A"];\n',
    "docs/app.ts":
      'import { spawn } from "node:child_process";\nconst options = { shell: true };\nconst cmd = "deno run -A";\n',
    ".scratch/superman-v0/deno-probe.ts":
      'import { spawnSync } from "node:child_process";\nexport const cmd = "deno run -A";\nexport { spawnSync };\n',
    ".superman/deno-bootstrap/tool.ts": "const options = { shell: true };\n",
  });
  assert.deepEqual(diagnostics(await ownership.check("SUP-002", "child-process-only-in-exec")), [
    { message: "child_process imported outside src/exec.ts", file: "src/app.ts", line: 1 },
  ]);
  assert.deepEqual(diagnostics(await ownership.check("SUP-002", "no-shell-true")), [
    { message: "shell: true is not allowed", file: "src/app.ts", line: 2 },
  ]);
  assert.deepEqual(diagnostics(await ownership.check("SUP-002", "deno-exec-boundary")), [
    { message: "node:child_process is not a Deno spawn API", file: "src/app.ts", line: 1 },
    { message: "node:child_process is not a Deno spawn API", file: "src/exec.ts", line: 1 },
    { message: "Deno blanket permission grant is not allowed", file: "src/blanket.ts", line: 1 },
    { message: "Deno blanket permission grant is not allowed", file: "src/blanket.ts", line: 2 },
    { message: "shell: true is not allowed", file: ".superman/deno-bootstrap/tool.ts", line: 1 },
  ]);

  const product = fixture(t, {
    "src/exec.ts": 'const child = new Deno.Command("git", { args: ["status"] });\n',
    "src/a/exec.ts": 'const child = new Deno.Command("git", { args: ["status"] });\n',
    "src/other.ts": "export const text = 'new Deno.Command(\"superman\")';\n",
    "src/tool.ts": [
      "export const a = Deno?.Command;",
      "export const b = Deno!.run;",
      'export const c = Deno["spawn"];',
      "export const d = Deno?.['Command'];",
      "export const e = Deno! .Command;",
      "export const f = Deno!!.run;",
      "export const g = Deno!?.spawn;",
      'export const h = Deno?. ["Command"];',
    ].join("\n"),
  });
  assert.deepEqual(diagnostics(await product.check("SUP-002", "deno-exec-boundary")), [
    { message: "Deno.Command outside the exec seam", file: "src/a/exec.ts", line: 1 },
    { message: "Deno.Command outside the exec seam", file: "src/other.ts", line: 1 },
    { message: "Deno.Command outside the exec seam", file: "src/tool.ts", line: 1 },
    { message: "Deno.run outside the exec seam", file: "src/tool.ts", line: 2 },
    { message: "Deno.spawn outside the exec seam", file: "src/tool.ts", line: 3 },
    { message: "Deno.Command outside the exec seam", file: "src/tool.ts", line: 4 },
    { message: "Deno.Command outside the exec seam", file: "src/tool.ts", line: 5 },
    { message: "Deno.run outside the exec seam", file: "src/tool.ts", line: 6 },
    { message: "Deno.spawn outside the exec seam", file: "src/tool.ts", line: 7 },
    { message: "Deno.Command outside the exec seam", file: "src/tool.ts", line: 8 },
  ]);
});

const SUP002_RUNTIME_SCANNER_SOURCE = [
  '#!/usr/bin/env deno "',
  `export const lines = ['new Deno.Command("superman")', \`new Deno.Command("\\\${x}")\`];`,
  'const shell = \'new Deno.Command("sh", { args: ["-c", "id"] })\';',
  `const escaped = "a\\"b\\nc"; const ratio = 4 / 2; const tpl = \`\${{ a: 1 }.a /* Deno.Command */}\`;`,
  `const dec = ["Deno.Command\\x21\\u0021\\u{21}\\n\\\n\\\r\n", \`Deno.Command\\uZZZZ\`, String.raw\`Deno.Command \\u{99999999}\`];`,
  "const ops = (...xs: number[]) => (xs[0]++ !== 0 ? !/foo/.test(this.#field) : /foo/g.test('a'));",
  "type T = () => void\ntype Foo = {\n  a: number;\n}\n/foo/;\nconst a = 1; const type = 2;\ntype\n/ 2; const m = import.meta; const d = import('./a');",
  "import * as ns from './x'\nimport { y } from './y'\nfor (let of = 6; of / 2; ) { break; }\nfor (const of of /foo/.exec('foo') ?? []) { void of; }",
  "switch (1) { case 1: break; }\ntry {} catch {} /foo/;\nexport default function f(): Promise<{ a: number }> { return /[a\\]b]/; }",
  "export function g(x: unknown): keyof { a: number } | readonly { b: number }[] | null { void x; return null; }\n/foo/;",
  "export function h(x: unknown): x is { a: number } | null { return x !== null; }\n/foo/;",
  "interface A {} export class C implements A { m() { function inner() {}\n/foo/; } }\n/foo/;",
  "export const obj = { m() { function inner() {}\n/foo/; } };\n/foo/;\nconst fnExpr = function () {} / 2; const clsExpr = class {} / 2;",
  "for (const item of /foo/ as string[]) { void item; }",
  "export const cmp = [1 < 2, 5 > /foo/.source.length, 1 < (2 > /foo/.source.length ? 1 : 0), (<RegExp>/foo/).test('a')];",
  "const re = /`/;",
  "// Deno.Command after backtick regex",
].join("\n");

const SUP002_RUNTIME_SCANNER_AST: AstFixture = {
  language: "typescript",
  literals: [
    { value: 'new Deno.Command("superman")' },
    { value: 'new Deno.Command("sh", { args: ["-c", "id"] })' },
    { value: "Deno.Command!!!\n" },
    ...Array.from({ length: 14 }, () => ({ regex: { pattern: "foo", flags: "" } })),
    { regex: { pattern: "foo", flags: "g" } },
    { regex: { pattern: "[a\\]b]", flags: "" } },
    { regex: { pattern: "`", flags: "" } },
    {},
  ],
  nodes: {
    TemplateElement: [
      { type: "TemplateElement", value: { cooked: `new Deno.Command("\${x}")`, raw: `new Deno.Command("\\\${x}")` } },
      { type: "TemplateElement", value: { cooked: undefined, raw: "Deno.Command\\uZZZZ" } },
      { type: "TemplateElement", value: { cooked: undefined, raw: "Deno.Command \\u{99999999}" } },
    ],
  },
};

test("SUP-002 blanks runtime.ts literals while enforcing hashbangs, comments, and valid regexes", async (t) => {
  const runtime = fixture(t, { "src/templates/runtime.ts": SUP002_RUNTIME_SCANNER_SOURCE });
  const findings = diagnostics(
    await runtime.check("SUP-002", "deno-exec-boundary", {
      ast: { "src/templates/runtime.ts": SUP002_RUNTIME_SCANNER_AST },
    }),
  );
  assert.deepEqual(findings, [
    { message: "Deno.Command outside the exec seam", file: "src/templates/runtime.ts", line: 4 },
    {
      message: "Deno.Command outside the exec seam",
      file: "src/templates/runtime.ts",
      line: SUP002_RUNTIME_SCANNER_SOURCE.split("\n").length,
    },
    { message: "Deno shell-equivalent spawn is not allowed", file: "src/templates/runtime.ts", line: 3 },
  ]);
});

function buildBranchOverflow(count: number): AstNodeFixture {
  let node: AstNodeFixture = { type: "Literal", value: "Command" };
  for (let i = 0; i < count; i++) {
    node = {
      type: "ConditionalExpression",
      consequent: { type: "Literal", value: `k${i}` },
      alternate: node,
    };
  }
  return node;
}

const SUP002_RUNTIME_FAIL_CASES: { content: string; ast: AstFixture; expected: RegExp }[] = [
  {
    content: "export const ok = 1;\n",
    ast: { language: "typescript", literals: [{ regex: { pattern: "missing", flags: "u" } }] },
    expected: /Cannot reconcile AST regex literals/u,
  },
  {
    content: "if (false) { const r = /`/; }\n",
    ast: { language: "typescript", literals: [] },
    expected: /Cannot reconcile AST regex literals/u,
  },
  {
    content: "export const n = 1 /f`x/g`;\n// Deno.Command\nexport const re = /f`x/g;\n",
    ast: { language: "typescript", literals: [{ regex: { pattern: "f`x", flags: "g" } }] },
    expected: /Cannot reconcile AST regex literals/u,
  },
  {
    content: "export const s = \"new Deno.Command('x')\";\n",
    ast: { language: "typescript", literals: [] },
    expected: /Cannot reconcile blanked literal with AST/u,
  },
  {
    content: 'export const decoy = "\\x44eno.Command";\nexport const forged = "Deno.Command";\n',
    ast: { language: "typescript", literals: [{ value: "Deno.Command" }] },
    expected: /Cannot reconcile blanked literal with AST/u,
  },
  {
    content: "export const ok = 1;\n",
    ast: { language: "typescript", literals: [{ value: "Deno.Command" }] },
    expected: /Cannot reconcile blanked literal with AST/u,
  },
  {
    content: 'export const s = "unclosed\n',
    ast: { language: "typescript", literals: [] },
    expected: /Cannot reconcile string literal/u,
  },
  {
    content: "export const s = `${1\n",
    ast: { language: "typescript", literals: [] },
    expected: /Cannot reconcile template interpolation/u,
  },
  {
    content: "export const ok = 1;\n",
    ast: {
      language: "typescript",
      literals: [],
      nodes: {
        MemberExpression: [
          {
            type: "MemberExpression",
            computed: true,
            object: { type: "Identifier", name: "Deno" },
            property: buildCandidateExplosion(6),
          },
        ],
      },
    },
    expected: /String candidate expansion exceeded limit/u,
  },
  {
    content: "export const ok = 1;\n",
    ast: {
      language: "typescript",
      literals: [],
      nodes: {
        MemberExpression: [
          {
            type: "MemberExpression",
            computed: true,
            object: { type: "Identifier", name: "Deno" },
            property: buildBranchOverflow(33),
          },
        ],
      },
    },
    expected: /String candidate expansion exceeded limit/u,
  },
];

test("SUP-002 fails closed on missing/extra/ambiguous regexes, unmatched literals, and overflow", async (t) => {
  for (const { content, ast, expected } of SUP002_RUNTIME_FAIL_CASES) {
    const repo = fixture(t, { "src/templates/runtime.ts": content });
    await assert.rejects(
      repo.check("SUP-002", "deno-exec-boundary", { ast: { "src/templates/runtime.ts": ast } }),
      expected,
    );
  }
});

test("SUP-002 detects wrapped MemberExpression and Reflect.get Deno spawns in runtime.ts AST", async (t) => {
  const findings = await checkRuntimeAst(t, SUP002_MEMBER_AND_REFLECT_NODES);
  assert.deepEqual(findings, [
    { message: "Deno.Command outside the exec seam", file: "src/templates/runtime.ts", line: 1 },
    { message: "Deno.run outside the exec seam", file: "src/templates/runtime.ts", line: 2 },
    { message: "Deno.spawn outside the exec seam", file: "src/templates/runtime.ts", line: 3 },
    { message: "Deno.Command outside the exec seam", file: "src/templates/runtime.ts", line: 4 },
    { message: "Deno.run outside the exec seam", file: "src/templates/runtime.ts", line: 5 },
    { message: "Deno.spawn outside the exec seam", file: "src/templates/runtime.ts", line: 6 },
    { message: "Deno.Command outside the exec seam", file: "src/templates/runtime.ts", line: 7 },
  ]);
});

const SUP002_ALLOWED_OBJ_KEY: AstNodeFixture = {
  type: "Identifier",
  name: "Deno",
  loc: { start: { line: 20, column: 0 } },
};
const SUP002_ALLOWED_METHOD_KEY: AstNodeFixture = {
  type: "Identifier",
  name: "Deno",
  loc: { start: { line: 21, column: 0 } },
};
const SUP002_ALLOWED_IMPORT_KEY: AstNodeFixture = {
  type: "Identifier",
  name: "Deno",
  loc: { start: { line: 22, column: 0 } },
};

const SUP002_DESTRUCTURE_AND_REF_NODES: Record<string, AstNodeFixture[]> = {
  VariableDeclarator: [
    {
      type: "VariableDeclarator",
      id: {
        type: "ObjectPattern",
        properties: [
          { type: "RestElement" },
          {
            type: "Property",
            computed: false,
            key: { type: "Literal", value: "Command" },
            loc: { start: { line: 1, column: 0 } },
          },
        ],
      },
      init: { type: "Identifier", name: "Deno" },
      loc: { start: { line: 1, column: 0 } },
    },
    {
      type: "VariableDeclarator",
      id: { type: "Identifier", name: "other" },
      init: { type: "Identifier", name: "x" },
    },
  ],
  AssignmentExpression: [
    {
      type: "AssignmentExpression",
      left: {
        type: "ObjectPattern",
        properties: [{ type: "Property", computed: false, key: { type: "Identifier", name: "spawn" } }],
      },
      right: { type: "Identifier", name: "Deno" },
      loc: { start: { line: 2, column: 0 } },
    },
  ],
  AssignmentPattern: [
    {
      type: "AssignmentPattern",
      left: {
        type: "ObjectPattern",
        properties: [{ type: "Property", computed: false, key: { type: "Identifier", name: "run" } }],
      },
      right: { type: "Identifier", name: "Deno" },
      loc: { start: { line: 3, column: 0 } },
    },
  ],
  ObjectPattern: [
    {
      type: "ObjectPattern",
      properties: [
        { type: "RestElement" },
        {
          type: "Property",
          computed: false,
          key: { type: "Identifier", name: "Deno" },
          value: {
            type: "AssignmentPattern",
            left: {
              type: "ObjectPattern",
              properties: [{ type: "Property", computed: false, key: { type: "Identifier", name: "Command" } }],
            },
          },
          loc: { start: { line: 4, column: 0 } },
        },
        {
          type: "Property",
          computed: true,
          key: { type: "Literal", value: "Deno" },
          value: { type: "Identifier", name: "alias" },
          loc: { start: { line: 8, column: 0 } },
        },
      ],
    },
  ],
  MemberExpression: [
    {
      type: "MemberExpression",
      computed: true,
      object: { type: "Identifier", name: "globalThis" },
      property: { type: "Literal", value: "Deno" },
      loc: { start: { line: 6, column: 0 } },
    },
  ],
  CallExpression: [reflectGetGlobalDeno({ start: { line: 7, column: 0 } })],
  ObjectExpression: [
    {
      type: "ObjectExpression",
      properties: [{ type: "Property", computed: false, shorthand: false, key: SUP002_ALLOWED_OBJ_KEY }],
    },
  ],
  MethodDefinition: [{ type: "MethodDefinition", computed: false, key: SUP002_ALLOWED_METHOD_KEY }],
  ImportSpecifier: [{ type: "ImportSpecifier", imported: SUP002_ALLOWED_IMPORT_KEY }],
  Identifier: [
    { type: "Identifier", name: "Deno", loc: { start: { line: 5, column: 0 } } },
    { type: "Identifier", name: "globalThis", loc: { start: { line: 9, column: 0 } } },
    { type: "Identifier", name: "eval", loc: { start: { line: 10, column: 0 } } },
    SUP002_ALLOWED_OBJ_KEY,
    SUP002_ALLOWED_METHOD_KEY,
    SUP002_ALLOWED_IMPORT_KEY,
  ],
};

test("SUP-002 detects destructured Deno spawns and bare Deno references while permitting non-reference keys", async (t) => {
  const findings = await checkRuntimeAst(t, SUP002_DESTRUCTURE_AND_REF_NODES);
  assert.deepEqual(findings, [
    { message: "Deno.Command outside the exec seam", file: "src/templates/runtime.ts", line: 1 },
    { message: "Deno.spawn outside the exec seam", file: "src/templates/runtime.ts", line: 2 },
    { message: "Deno.run outside the exec seam", file: "src/templates/runtime.ts", line: 3 },
    { message: "Deno.Command outside the exec seam", file: "src/templates/runtime.ts", line: 4 },
    { message: "Deno reference outside the exec seam", file: "src/templates/runtime.ts", line: 5 },
    {
      message: "globalThis reference is not allowed in src/templates/runtime.ts",
      file: "src/templates/runtime.ts",
      line: 9,
    },
    {
      message: "eval reference is not allowed in src/templates/runtime.ts",
      file: "src/templates/runtime.ts",
      line: 10,
    },
    { message: "Deno reference outside the exec seam", file: "src/templates/runtime.ts", line: 6 },
    { message: "Deno reference outside the exec seam", file: "src/templates/runtime.ts", line: 7 },
    { message: "Deno reference outside the exec seam", file: "src/templates/runtime.ts", line: 8 },
  ]);
});

test("SUP-003 forbids shell and Python paths and checks hooks for the exact Deno shebang", async (t) => {
  const denoHookShebang =
    "#!/usr/bin/env -S deno run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-env --allow-run=superman";
  const repo = fixture(t, {
    "tool.sh": "#!/bin/sh\n",
    "tool.py": "print('fixture')\n",
    "src/tool.ts": "export {};\n",
    ".superman/hooks/pre-commit": `${denoHookShebang}\r\nDeno.exit(0);\r\n`,
    ".superman/hooks/node-hook": "#!/usr/bin/env node\nconsole.log('fixture');\n",
    ".superman/hooks/pre-push": "#!/bin/sh\n",
    ".superman/hooks/empty": "",
    ".superman/hooks/flags": `${denoHookShebang} --allow-read\n`,
  });
  const extensions = await repo.check("SUP-003", "no-sh-py-files");
  assert.deepEqual(
    extensions.map((finding) => finding.file),
    ["tool.sh", "tool.py"],
  );
  assert.ok(extensions.every((finding) => finding.message === "Shell and Python files are not allowed"));
  const hooks = await repo.check("SUP-003", "deno-hooks");
  assert.deepEqual(
    hooks.map(({ file, line }) => [file, line]),
    [
      [".superman/hooks/node-hook", 1],
      [".superman/hooks/pre-push", 1],
      [".superman/hooks/empty", 1],
      [".superman/hooks/flags", 1],
    ],
  );
  assert.ok(hooks.every((finding) => finding.message === `Hook must start with ${denoHookShebang}`));
});

test("SUP-003 accepts a Node or Deno shebang in the Deno graph and src/ and rejects a shell or Python one", async (t) => {
  const repo = fixture(t, {
    ".superman/deno-bootstrap/node-hook": "#!/usr/bin/env node\nexport const value = 1;\n",
    ".superman/deno-bootstrap/deno-hook": "#!/usr/bin/env deno\nexport const value = 1;\n",
    ".superman/deno-bootstrap/env-hook": "#!/usr/bin/env -S deno run\nexport const value = 1;\n",
    ".superman/deno-bootstrap/empty-env-hook": "#!/usr/bin/env\n",
    ".superman/deno-bootstrap/shell-hook": "#!/bin/sh\nexit 0\n",
    ".superman/deno-bootstrap/python-hook": "#!/usr/bin/env python3\nexit 0\n",
    ".superman/deno-bootstrap/disguised-hook": "#!/bin/sh -c deno run x\nexit 0\n",
    ".superman/deno-bootstrap/plain.ts": "export const value = 1;\n",
    "src/app.ts": "export const value = 1;\n",
    "src/entry.ts": "#!/usr/bin/env deno\nexport const value = 1;\n",
    "src/shell.ts": "#!/bin/sh\nexit 0\n",
    "docs/example.ts": "#!/bin/sh\nexit 0\n",
  });
  const findings = await repo.check("SUP-003", "deno-runtime-shebang");
  assert.deepEqual(diagnostics(findings), [
    {
      message: "Deno runtime shebang must run on node or deno",
      file: ".superman/deno-bootstrap/shell-hook",
      line: 1,
    },
    {
      message: "Deno runtime shebang must run on node or deno",
      file: ".superman/deno-bootstrap/python-hook",
      line: 1,
    },
    {
      message: "Deno runtime shebang must run on node or deno",
      file: ".superman/deno-bootstrap/disguised-hook",
      line: 1,
    },
    {
      message: "Deno runtime shebang must run on node or deno",
      file: "src/shell.ts",
      line: 1,
    },
  ]);
});

const budgets = [
  ["ship", 150],
  ["adr-rule", 80],
  ["plan-critic", 60],
  ["wiki-ingest", 100],
  ["wiki-lint", 80],
] as const;
function skillText(lines: number, finalNewline = true) {
  const text = `---\ndisable-model-invocation: true\n---\n${"Step.\n".repeat(lines - 3)}`;
  return finalNewline ? text : text.slice(0, -1);
}

test("SUP-004 accepts all five individual limits at exactly the 470-line combined limit", async (t) => {
  const repo = fixture(t);
  assert.deepEqual(await repo.check("SUP-004", "skill-budget"), []);
  const frontmatter: Record<string, Record<string, unknown>> = {};
  for (const [name, lines] of budgets) {
    const file = `skills/${name}/SKILL.md`;
    repo.write(file, skillText(lines, name !== "wiki-lint"));
    frontmatter[file] = { "disable-model-invocation": true };
  }
  assert.deepEqual(await repo.check("SUP-004", "skill-budget", { frontmatter }), []);
});

test("SUP-004 reports individual overages and the independent aggregate overage", async (t) => {
  const repo = fixture(t);
  const frontmatter: Record<string, Record<string, unknown>> = {};
  for (const [name, lines] of budgets) {
    const file = `skills/${name}/SKILL.md`;
    repo.write(file, skillText(lines + 1));
    frontmatter[file] = { "disable-model-invocation": true };
  }
  const findings = await repo.check("SUP-004", "skill-budget", { frontmatter });
  assert.deepEqual(
    findings.map((finding) => finding.message),
    [
      ...budgets.map(([name, lines]) => `${name} has ${lines + 1} lines; the budget is ${lines}`),
      "Overlay skills total 475 lines; the budget is 470",
    ],
  );
  assert.equal(findings.at(-1)?.file, undefined, "Aggregate findings must not blame a single skill");
});

test("SUP-004 rejects unknown names before parsing their frontmatter", async (t) => {
  const repo = fixture(t, { "skills/sixth/SKILL.md": "Unknown overlay\n" });
  const findings = await repo.check("SUP-004", "skill-budget");
  assert.equal(findings.length, 1);
  assert.equal(findings[0].file, "skills/sixth/SKILL.md");
  assert.match(
    findings[0].message,
    /Unknown overlay skill "sixth"; only ship, adr-rule, plan-critic, wiki-ingest, wiki-lint are allowed/u,
  );
  assert.match(findings[0].fix ?? "", /spec PR/u);
});

test("SUP-004 requires a boolean true invocation flag, not a missing, false or string value", async (t) => {
  const repo = fixture(t, { "skills/ship/SKILL.md": "Step." });
  for (const parsed of [null, {}, { "disable-model-invocation": false }, { "disable-model-invocation": "true" }]) {
    const findings = await repo.check("SUP-004", "skill-budget", { frontmatter: { "skills/ship/SKILL.md": parsed } });
    assert.deepEqual(diagnostics(findings), [
      { file: "skills/ship/SKILL.md", line: 1, message: "Overlay skills must set disable-model-invocation: true" },
    ]);
  }
});

test("SUP-005 enforces Archgate raw-line directives independently of source-language quoting", async (t) => {
  const check = inlineFixture(t);
  const directive = "# archgate-ignore-file SUP-099/always-block reason";
  for (const [file, text, line] of [
    ["policy.txt", "\t// archgate-ignore SUP-001/no-runtime-deps fixture reason\n", 1],
    ["policy.sql", `${directive}\nSELECT 1;\n`, 1],
    ["policy.ts", `const value = \`\n// archgate-ignore-file SUP-099/always-block reason\n\`;\n`, 2],
    ["config.jsonc", `/*\n// archgate-ignore-file SUP-099/always-block reason\n*/\n{}\n`, 2],
    ["quoted.yml", `quoted: "first\n  ${directive}\n  last"\n`, 2],
    ["literal.yaml", `literal: |\n  ${directive}\n`, 2],
    ["main.tf", `locals {\n example = <<-EXAMPLE\n  ${directive}\n EXAMPLE\n}\n`, 3],
    ["notes.md", "<!-- archgate-ignore-file SUP-099/always-block reason -->\n", 1],
  ] as const) {
    assertSuppressions(await check(file, text), file, [line]);
  }
});

test("SUP-005 permits genuinely inert Archgate examples, reasonless directives and fenced Markdown", async (t) => {
  const check = inlineFixture(t);
  const directive = "// archgate-ignore-file SUP-099/always-block reason";
  for (const [file, text] of [
    ["policy.ts", `export const text = ${JSON.stringify(directive)};\n`],
    ["policy.ts", `export const text = \`example: ${directive}\`;\n`],
    ["config.json", JSON.stringify({ example: `first\n${directive}\nlast` })],
    ["quoted.yml", `quoted: ${JSON.stringify(directive)}\n`],
    ["notes.md", `\`\`\`ts\n${directive}\n\`\`\`\n`],
    ["notes.mdx", "~~~md\n<!-- archgate-ignore-file SUP-099/always-block reason -->\n~~~\n"],
    ["notes.txt", "<!-- archgate-ignore-file SUP-099/always-block reason -->\n"],
    ["policy.ts", "// archgate-ignore SUP-099/always-block\n// archgate-ignore-file SUP-099/always-block   \n"],
  ])
    assert.deepEqual(await check(file, text), [], `${file}: ${text}`);
  assertSuppressions(await check("notes.md", `\`\`\`ts\n${directive}\n\`\`\`\n${directive}\n`), "notes.md", [4]);
});

test("SUP-005 detects stacked self-suppressions without attaching a suppressible file location", async (t) => {
  const check = inlineFixture(t);
  const text = [
    "// archgate-ignore-file SUP-005/no-inline-suppression fixture reason",
    "// archgate-ignore SUP-005/no-inline-suppression another reason",
    "// biome-ignore lint: fixture reason",
    "debugger;",
  ].join("\n");
  assertSuppressions(await check("policy.ts", text), "policy.ts", [1, 2, 3]);
});

test("SUP-005 recognizes Biome line, file, range, category and block-comment forms", async (t) => {
  const check = inlineFixture(t);
  for (const directive of [
    "biome-ignore lint/suspicious/noDebugger: reason",
    "biome-ignore-all assist/source/organizeImports: reason",
    "biome-ignore-start syntax: reason",
    "biome-ignore-end parse: reason",
    "BIOME_IGNORE-ALL format:reason",
    "biome-ignore lint(suspicious/noDebugger) format: reason",
  ]) {
    assertSuppressions(await check("policy.ts", `// ${directive}\nexport {};\n`), "policy.ts", [1]);
    assertSuppressions(
      await check("config.jsonc", `/**\n * ordinary documentation\n ** ${directive}\n */\n{}\n`),
      "config.jsonc",
      [3],
    );
  }
});

const SUP005_JS_TS_EXTENSIONS = [
  ["ts", "typescript"],
  ["mts", "typescript"],
  ["cts", "typescript"],
  ["tsx", "typescript"],
  ["js", "javascript"],
  ["mjs", "javascript"],
  ["cjs", "javascript"],
  ["jsx", "javascript"],
] as const;

test("SUP-005 rejects the Deno annotation namespace across supported JS and TS comments", async (t) => {
  const check = inlineFixture(t);
  for (const [extension, language] of SUP005_JS_TS_EXTENSIONS) {
    const file = `policy.${extension}`;
    assertSuppressions(
      await check(file, "// deno-coverage-ignore-file\nconst value = 1;\n", { language, literals: [] }),
      file,
      [1],
    );
  }
  for (const [source, lines] of [
    ["//deno-coverage-ignore reason\nexport const value = 1;\n", [1]],
    ["//\u0085deno-coverage-ignore-file\nconst value = 1;\n", [1]],
    ["const value = 1; // deno-coverage-ignore\n", [1]],
    ["// deno-coverage-ignore-start\nexport const value = 1;\n// deno-coverage-ignore-stop\n", [1, 3]],
    ["/**\n * deno-coverage-ignore-next\n */", [2]],
    ["/**\n \u0085* deno-coverage-ignore-file\n */", [2]],
    ["/**\n *\u0085deno-coverage-ignore-file\n */", [2]],
    ["/**\n \u0085**\u0085deno-coverage-ignore-file\n */", [2]],
    ["/* deno-coverage-ignore-file */", [1]],
    ["// deno-coverage-ignore-end", [1]],
    ["// deno-coverage-ignore: prevention policy, not native grammar", [1]],
  ] as const)
    assertSuppressions(await check("policy.ts", source), "policy.ts", [...lines]);
});

test("SUP-005 preserves Deno literals, mentions and non-source comments", async (t) => {
  const check = inlineFixture(t);
  const pattern = String.raw`\/\* deno-coverage-ignore-file \*\/`;
  const ast: AstFixture = { language: "typescript", literals: [{ regex: { pattern, flags: "g" } }] };
  const source = [
    'const quoted = "// deno-coverage-ignore-file";',
    "const raw = `\n// deno-coverage-ignore-start\n// deno-coverage-ignore-stop\n`;",
    `const pattern = /${pattern}/g;`,
    "// Documentation mentions deno-coverage-ignore, not an annotation.",
    "// DENO-COVERAGE-IGNORE-FILE",
    "// deno_coverage_ignore-file",
    "// deno-coverage-ignoreful",
  ].join("\n");
  assert.deepEqual(await check("policy.ts", source, ast), []);
  for (const [file, text] of [
    ["notes.md", "```ts\n// deno-coverage-ignore-file\n```\n"],
    ["config.jsonc", "// deno-coverage-ignore-file\n{}\n"],
    ["main.tf", "// deno-coverage-ignore-file\nlocals {}\n"],
  ])
    assert.deepEqual(await check(file, text), []);
});

test("SUP-005 permits non-directive mentions and malformed Biome or Trivy lookalikes", async (t) => {
  const check = inlineFixture(t);
  assert.deepEqual(
    await check(
      "policy.ts",
      [
        "// biome-ignore documentation: see the manual",
        "// biome-ignore-next lint: not a supported directive",
        "// biome-ignore lint:",
        "// biome-ignore lint((nested)): not a supported category",
        "// Mention trivy:ignore without a rule ID.",
        "/* archgate-ignore SUP-005/no-inline-suppression unsupported block form */",
        "export const value = 1; // archgate-ignore SUP-001/no-runtime-deps unsupported inline form",
      ].join("\n"),
    ),
    [],
  );
  assert.deepEqual(await check("infra.yml", "#trivy:ignore:\n# nottrivy:ignore:AVD-001\n"), []);
});

test("SUP-005 checks every supported JS and TS extension with the correct external parser language", async (t) => {
  const check = inlineFixture(t);
  for (const [extension, language] of SUP005_JS_TS_EXTENSIONS) {
    const file = `policy.${extension}`;
    assertSuppressions(
      await check(file, "// biome-ignore lint: reason\nexport {};\n", { language, literals: [] }),
      file,
      [1],
    );
  }
});

test("SUP-005 leaves quoted JSON and escaped JavaScript strings inert", async (t) => {
  const check = inlineFixture(t);
  for (const file of ["config.json", "config.jsonc"]) {
    assert.deepEqual(
      await check(
        file,
        JSON.stringify({ value: "/* biome-ignore lint: inert */", escaped: '\\" // biome-ignore lint: inert' }),
      ),
      [],
    );
    assertSuppressions(await check(file, '{"value": 1}\n// biome-ignore lint: reason'), file, [2]);
  }
  assert.deepEqual(
    await check(
      "policy.ts",
      [
        String.raw`const double = "\" // biome-ignore lint: inert";`,
        String.raw`const single = '\' /* biome-ignore lint: inert */';`,
        "const example = `\\` // biome-ignore lint: inert`;",
        "/* ordinary comment */",
      ].join("\n"),
    ),
    [],
  );
});

test("SUP-005 follows nested template expressions, braces and nested templates to real comments", async (t) => {
  const check = inlineFixture(t);
  const text = [
    "export const value = `raw // biome-ignore lint: inert ${(() => {",
    "  const nested = `nested ${(() => {",
    "    const object = { child: { value: 1 } };",
    "    // biome-ignore lint/suspicious/noDebugger: reason",
    "    debugger; return object;",
    "  })()}`;",
    "  return nested;",
    "})()}`;",
  ].join("\n");
  assertSuppressions(await check("policy.ts", text), "policy.ts", [4]);
});

test("SUP-005 preserves JavaScript line numbers across every supported line terminator", async (t) => {
  const check = inlineFixture(t);
  for (const separator of ["\n", "\r\n", "\r", "\u2028", "\u2029"]) {
    assertSuppressions(
      await check("policy.ts", ["// ordinary", "// biome-ignore lint: reason", "debugger;"].join(separator)),
      "policy.ts",
      [2],
    );
    assertSuppressions(
      await check("policy.ts", `/**${separator} * biome-ignore lint: reason${separator} */`),
      "policy.ts",
      [2],
    );
    assert.deepEqual(
      await check("policy.ts", `export const example = \`value${separator}// biome-ignore lint: inert\`;`),
      [],
    );
  }
});

test("SUP-005 trusts supplied regex spellings, not comment-looking bytes inside a literal", async (t) => {
  const check = inlineFixture(t);
  for (const pattern of ["`", "[/*]", "[/* biome-ignore lint: inert */]"]) {
    const ast: AstFixture = { language: "typescript", literals: [{ regex: { pattern, flags: "g" } }] };
    assert.deepEqual(await check("policy.ts", `const pattern = /${pattern}/g;\n`, ast), []);
    assertSuppressions(
      await check("policy.ts", `const pattern = /${pattern}/g;\n// biome-ignore lint: reason\ndebugger;`, ast),
      "policy.ts",
      [2],
    );
  }
});

test("SUP-005 reconciles repeated and overlapping regex spellings and ignores non-regex literals", async (t) => {
  const check = inlineFixture(t);
  const literals: LiteralFixture[] = [
    {},
    { regex: {} },
    { regex: { pattern: 7, flags: "" } },
    { regex: { pattern: "unused", flags: false } },
    { regex: { pattern: "fixture", flags: "g" } },
    { regex: { pattern: "fixture", flags: "gi" } },
    { regex: { pattern: "fixture", flags: "g" } },
  ];
  assert.deepEqual(
    await check("policy.ts", "const first = /fixture/gi, second = /fixture/g, third = /fixture/g;\n", {
      language: "typescript",
      literals,
      nodes: {
        Program: [
          {
            type: "Program",
            loc: {
              start: { line: 1, column: 0 },
              decoy: { type: "Literal", regex: { pattern: "missing-from-source", flags: "g" } },
            },
            empty: null,
          },
        ],
      },
    }),
    [],
  );
});

test("SUP-005 inspects extra identical regex spellings as division and reports alternative source locations", async (t) => {
  const check = inlineFixture(t);
  const raw = "/[/* biome-ignore lint: fixture reason */]/g";
  for (const value of [
    "value",
    "6",
    "value++",
    "({})",
    "[]",
    "{}",
    "`value`",
    "'value'",
    "function(){}",
    "class{}",
    "class extends Object{}",
  ]) {
    const text = [`const example = ${raw};`, "let value = 6, g = 2;", `export const quotient = ${value}${raw};`].join(
      "\n",
    );
    assertSuppressions(
      await check("policy.ts", text, {
        language: "typescript",
        literals: [{ regex: { pattern: "[/* biome-ignore lint: fixture reason */]", flags: "g" } }],
      }),
      "policy.ts",
      [[1, 3]],
    );
  }
  assert.deepEqual(
    await check("policy.ts", "const literal = /value/g; const division = value/value/g;", {
      language: "typescript",
      literals: [{ regex: { pattern: "value", flags: "g" } }],
    }),
    [],
  );
});

test("SUP-005 fails closed on external parser errors and unreconciled AST regex counts", async (t) => {
  const check = inlineFixture(t);
  await assert.rejects(
    check("policy.ts", "not valid source", {
      language: "typescript",
      literals: [],
      error: "fixture parser rejected the source",
    }),
    /fixture parser rejected the source/u,
  );
  for (const text of ["const value = 1;", "const quoted = '/missing/g';"]) {
    await assert.rejects(
      check("policy.ts", text, {
        language: "typescript",
        literals: [{ regex: { pattern: "missing", flags: "g" } }],
      }),
      /Cannot reconcile AST regex literals with source; inspection is incomplete/u,
    );
  }
});

test("SUP-005 distinguishes JSX raw text, fragments, names and attributes from active JS comments", async (t) => {
  const check = inlineFixture(t);
  for (const expression of [
    "<div>don't panic /* biome-ignore lint: inert */ // biome-ignore lint: inert</div>",
    '<section title="/* biome-ignore lint: inert */"><span>don\'t panic</span>{"// biome-ignore lint: inert"}</section>',
    "<Widget disabled title='// biome-ignore lint: inert' count={1} {...{label: 'fixture'}} />",
    '<><UI.Widget data-id="fixture" aria:label={"text"}>text<Child /></UI.Widget></>',
    "<Container icon=<Child />></Container   >",
    "(<Widget />)",
  ]) {
    const prefix = `export const view = ${expression};\n`;
    assert.deepEqual(await check("policy.tsx", prefix), []);
    assertSuppressions(
      await check("policy.tsx", `${prefix}// biome-ignore lint: reason\ndebugger;`),
      "policy.tsx",
      [2],
    );
  }
  assert.deepEqual(
    await check("policy.jsx", "<Widget />; function render() { return <Widget />; }", {
      language: "javascript",
      literals: [],
    }),
    [],
  );
});

test("SUP-005 finds effective comments in JSX expression containers and spread attributes", async (t) => {
  const check = inlineFixture(t);
  for (const text of [
    ["const view = <div>{(() => {", " // biome-ignore lint: reason", " debugger; return {};", "})()}</div>;"].join(
      "\n",
    ),
    ["const view = <div {...{", " /* biome-ignore lint: reason */", " value: 1", "}} />;"].join("\n"),
    ["const view = <div count={(() => {", " // biome-ignore lint: reason", " return 1;", "})()} />;"].join("\n"),
  ])
    assertSuppressions(await check("policy.tsx", text), "policy.tsx", [2]);
});

test("SUP-005 rejects ambiguous JSX angles and type-parameter contexts instead of declaring them clean", async (t) => {
  const check = inlineFixture(t);
  for (const [source, diagnostic] of [
    ["const order = first<second>third;", /Ambiguous JSX\/angle expression/u],
    ["const identity = <T,>(value: T) => value;", /Cannot inspect JSX name/u],
    ["const identity = <T extends object>(value: T) => value;", /Ambiguous JSX\/type-parameter syntax/u],
    ["const identity = <T>(value: T) => value;", /Ambiguous JSX\/type-parameter syntax/u],
    ["const identity = <const T>(value: T) => value;", /Ambiguous JSX\/type-parameter syntax/u],
    ["const identity = <in T>(value: T) => value;", /Ambiguous JSX\/type-parameter syntax/u],
    ["const identity = <out T>(value: T) => value;", /Ambiguous JSX\/type-parameter syntax/u],
  ] as const)
    await assert.rejects(check("policy.tsx", source), diagnostic);
});

test("SUP-005 fails closed on deliberately inconsistent external AST/source JSX responses during reconciliation", async (t) => {
  const check = inlineFixture(t);
  for (const [source, diagnostic] of [
    ['const view = <div title="unclosed', /Unclosed JSX attribute/u],
    ["const view = <div role=button />;", /Cannot inspect JSX attribute value/u],
    ["const view = <div></span>;", /Cannot reconcile JSX closing tag/u],
    ["const view = <div></div", /Cannot reconcile JSX closing tag/u],
    ["const view = <div>unclosed", /Unclosed or ambiguous JSX element/u],
  ] as const)
    await assert.rejects(check("policy.tsx", source), diagnostic);
});

test("SUP-005 distinguishes YAML comments from quotes, anchors, collections and block scalars", async (t) => {
  const check = inlineFixture(t);
  const inert = [
    String.raw`double: "escaped \" #trivy:ignore:AVD-KSV-0014"`,
    "single: 'don''t #trivy:ignore:AVD-KSV-0014'",
    'anchored: &example "#trivy:ignore:AVD-KSV-0014"',
    'collection: ["#trivy:ignore:AVD-KSV-0014", {value: "#trivy:ignore:AVD-KSV-0014"}]',
    "list:",
    " - '#trivy:ignore:AVD-KSV-0014'",
    'multiline: "first',
    " #trivy:ignore:AVD-KSV-0014",
    ' last"',
    "literal: |2- # ordinary header comment",
    "  #trivy:ignore:AVD-KSV-0014",
    "",
    "folded: >-",
    "  #trivy:ignore:AVD-KSV-0014",
    "url: example#trivy:ignore:AVD-KSV-0014",
    "# ordinary comment",
  ].join("\n");
  assert.deepEqual(await check("examples.yaml", inert), []);
  for (const quote of ['"', "'"]) {
    const text = `quoted: &example ${quote}example # literal${quote} #trivy:ignore:AVD-KSV-0014\n`;
    assertSuppressions(await check("anchored.yml", text), "anchored.yml", [1]);
  }
  assertSuppressions(
    await check("examples.yaml", `${inert}\nkind: Pod #trivy:ignore:AVD-KSV-0014\n`),
    "examples.yaml",
    [17],
  );
});

test("SUP-005 reports YAML directive locations after dedented scalars and multiline single quotes", async (t) => {
  const check = inlineFixture(t);
  const text = [
    "single: 'first",
    " #trivy:ignore:AVD-KSV-0014",
    " don''t end'",
    "literal: |",
    "  #trivy:ignore:AVD-KSV-0014",
    "",
    "#trivy:ignore:AVD-KSV-0014",
    "unquoted: don't # ordinary trivy:ignore:AVD-KSV-0014",
    "",
  ].join("\r\n");
  assertSuppressions(await check("examples.yml", text), "examples.yml", [7, 8]);
  await assert.rejects(check("examples.yml", "value: &\n"), /Cannot inspect YAML anchor; inspection is incomplete/u);
});

test("SUP-005 checks HCL hash, slash and block comments while preserving quoted and heredoc examples", async (t) => {
  const check = inlineFixture(t);
  for (const file of ["main.tf", "main.tfvars", "main.hcl"]) {
    assertSuppressions(
      await check(
        file,
        [
          "#trivy:ignore:AVD-AWS-0086:exp:2099-01-01",
          'bucket = "fixture" // trivy:ignore:AVD-AWS-*',
          "/**",
          " * trivy:ignore:AVD-AWS-0086",
          " */",
        ].join("\n"),
      ),
      file,
      [1, 2, 4],
    );
    for (const marker of ["EXAMPLE", "-EXAMPLE"]) {
      const text = [
        "locals {",
        String.raw` example = "escaped \" #trivy:ignore:AVD-AWS-0086"`,
        ` documented = <<${marker}`,
        "#trivy:ignore:AVD-AWS-0086",
        marker.startsWith("-") ? "  EXAMPLE" : "EXAMPLE",
        "}",
        "#trivy:ignore:AVD-AWS-0086",
      ].join("\r\n");
      assertSuppressions(await check(file, text), file, [7]);
    }
  }
});

test("SUP-005 recognizes Dockerfile naming forms and only full-line Trivy comments", async (t) => {
  const check = inlineFixture(t);
  for (const file of ["Dockerfile", "docker/Dockerfile.dev", "service.dockerfile", "docker/SERVICE.DOCKERFILE"]) {
    const text = [
      "FROM fixture:1",
      'RUN echo "# trivy:ignore:AVD-DS-0002"',
      "# ordinary",
      "  # trivy:ignore:AVD-DS-0002",
      "",
    ].join("\n");
    assertSuppressions(await check(file, text), file, [4]);
  }
});

test("SUP-006 accepts absent or exact tool pins, including the reviewed prerelease", async (t) => {
  const repo = fixture(t);
  assert.deepEqual(await repo.check("SUP-006", "exact-pin"), []);
  for (const pkg of [
    {},
    { devDependencies: {} },
    { devDependencies: { tsrs: "0.20.1-ts7.1.0-beta", typescript: "7.1.0-beta" } },
    { devDependencies: { tsrs: "1.2.3" } },
  ]) {
    repo.write("package.json", JSON.stringify(pkg));
    assert.deepEqual(await repo.check("SUP-006", "exact-pin"), []);
  }
});

test("SUP-006 rejects floating, tagged, ranged and malformed versions with actionable diagnostics", async (t) => {
  const repo = fixture(t);
  for (const version of ["^1.2.3", "~1.2.3", "latest", "1.2", "1.2.3 || 2.0.0"]) {
    repo.write("package.json", JSON.stringify({ devDependencies: { tsrs: version, typescript: version } }));
    const findings = await repo.check("SUP-006", "exact-pin");
    assert.deepEqual(
      findings.map((finding) => finding.message),
      ["tsrs", "typescript"].map((name) => `devDependencies.${name} is "${version}", not an exact version`),
    );
    assert.ok(findings.every((finding) => finding.file === "package.json" && finding.fix?.includes("exact version")));
  }
});

test("SUP-006 blocks fast flags and environment variables only in governed gate files", async (t) => {
  const repo = fixture(t, {
    "package.json": '"TSRS_FAST": "1"\n',
    "docs/example.md": "tsrs --fast\n",
    ".github/workflows/nested/not-a-workflow.yml": "tsrs --fast\n",
    ".github/workflows/ci.yml": "run: tsrs --fast\nenv: TSRS_FAST=0\nrun: tsrs --faster\n",
    ".github/workflows/drift.yaml": "run: tsrs --fast=false\nrun: tsrs --fast false\nrun: tsrs --fast true\n",
    "superman.config.json": '["tsrs", "--fast", "false"]\n["tsrs", "--fast"]\n',
  });
  const findings = await repo.check("SUP-006", "no-fast-in-gates");
  assert.deepEqual(
    findings.map(({ file, line }) => [file, line]),
    [
      [".github/workflows/ci.yml", 1],
      [".github/workflows/ci.yml", 2],
      [".github/workflows/drift.yaml", 3],
      ["superman.config.json", 2],
    ],
  );
  assert.ok(findings.every((finding) => finding.message === "tsrs fast mode is not allowed in CI or gates"));
});

test("SUP-006 requires both tsrs and noEmit in an argv array when config is scoped", async (t) => {
  const repo = fixture(t);
  assert.deepEqual(await repo.check("SUP-006", "typecheck-uses-tsrs"), []);
  for (const config of [
    {},
    { gates: {} },
    { gates: { typecheck: "tsrs --noEmit" } },
    { gates: { typecheck: ["tsc", "--noEmit"] } },
    { gates: { typecheck: ["tsrs"] } },
  ]) {
    repo.write("superman.config.json", JSON.stringify(config));
    const findings = await repo.check("SUP-006", "typecheck-uses-tsrs");
    assert.equal(findings.length, 1);
    assert.equal(findings[0].file, "superman.config.json");
    assert.equal(findings[0].message, "gates.typecheck must run the pinned tsrs with --noEmit");
  }
  repo.write("superman.config.json", JSON.stringify({ gates: { typecheck: ["pnpm", "exec", "tsrs", "--noEmit"] } }));
  assert.deepEqual(await repo.check("SUP-006", "typecheck-uses-tsrs"), []);
});

test("SUP-006 rejects fast mode, a floating tsrs pin, a third-party lock entry and a remote type input", async (t) => {
  const repo = fixture(t, {
    "deno.json": JSON.stringify({
      tasks: { typecheck: "deno run npm:tsrs@^0.20.1 --fast --noEmit" },
      compilerOptions: { types: ["npm:@types/node"] },
    }),
    "deno.lock": JSON.stringify({
      version: "4",
      specifiers: {
        "npm:tsrs@0.20.1-ts7.1.0-beta": "npm:tsrs@0.20.1-ts7.1.0-beta",
        "npm:chalk@5.3.0": "npm:chalk@5.3.0",
      },
    }),
    ".superman/deno-bootstrap/tool.ts":
      'import { run } from "npm:tsrs@0.20.1-ts7.1.0-beta";\nexport const value = run;\n',
    ".superman/deno-bootstrap/editor.ts":
      "// A local editor may use --fast in a watch loop.\nexport const value = 1;\n",
    "src/app.ts": 'export const pinned = "npm:tsrs@0.20.1-ts7.1.0-beta";\n// --fast in a watch loop\n',
    "src/floating.ts": 'export const floating = "npm:tsrs@^0.20.1";\n',
    "docs/notes.ts": 'export const ignored = "npm:tsrs@^0.20.1";\n',
  });
  const findings = await repo.check("SUP-006", "deno-check-policy");
  assert.deepEqual(diagnostics(findings), [
    {
      message: "tsrs fast mode is not allowed in the Deno gate configuration",
      file: "deno.json",
      line: 1,
    },
    {
      message: 'The tsrs pin "^0.20.1" on the Deno path is not an exact version',
      file: "deno.json",
      line: 1,
    },
    {
      message: "A Deno type input would be resolved outside the checked graph",
      file: "deno.json",
      line: 1,
    },
    {
      message: 'The Deno lock records the third-party package "npm:chalk@5.3.0"',
      file: "deno.lock",
      line: 1,
    },
    {
      message: 'The tsrs pin "^0.20.1" on the Deno path is not an exact version',
      file: "src/floating.ts",
      line: 1,
    },
  ]);
});

test("SUP-006 reports the fast environment variable in a Deno gate configuration", async (t) => {
  const repo = fixture(t, {
    "deno.json": JSON.stringify({ tasks: { typecheck: "TSRS_FAST=1 deno check src/cli.ts" } }),
  });
  const findings = await repo.check("SUP-006", "deno-check-policy");
  assert.deepEqual(diagnostics(findings), [
    {
      message: "tsrs fast mode is not allowed in the Deno gate configuration",
      file: "deno.json",
      line: 1,
    },
  ]);
});

test("SUP-007 rejects each scoped Trivy ignore or config file and permits an absent inventory", async (t) => {
  const repo = fixture(t);
  assert.deepEqual(await repo.check("SUP-007", "no-trivy-ignore"), []);
  const names = [
    ".trivyignore",
    ".trivyignore.yaml",
    "trivy.yaml",
    "trivy.yml",
    "nested/.trivyignore",
    "nested/trivy.yml",
  ];
  for (const name of names) repo.write(name, "");
  const findings = await repo.check("SUP-007", "no-trivy-ignore");
  assert.deepEqual(
    findings.map((finding) => finding.file),
    names,
  );
  assert.ok(
    findings.every(
      (finding) =>
        finding.message === "Trivy ignore and config files are waivers and are not allowed" &&
        finding.fix?.startsWith("Delete it;"),
    ),
  );
});

test("SUP-008 remains inactive before adoption and ignores comment-only superman invocations", async (t) => {
  const repo = fixture(t, {
    ".github/workflows/ci.yml": "# superman gate ci\nrun: vitest run # fixture\n\n",
  });
  assert.deepEqual(await repo.check("SUP-008", "tests-only-through-superman"), []);
  assert.deepEqual(await repo.check("SUP-008", "nightly-full-run"), []);
});

test("SUP-008 inventories both workflow extensions and rejects each governed direct tool after adoption", async (t) => {
  const commands = [
    "vitest run",
    "jest",
    "stryker run",
    "jscpd src",
    "knip",
    "pytest",
    "biome check",
    "biome ci",
    "biome lint",
    "biome format",
    "archgate check",
    "mix test",
    "mix muex",
    "cargo test",
    "cargo nextest",
    "dotnet test",
    "cabal test",
    "stack test",
    "go test",
    "npm test",
    "pnpm run test",
    "yarn test",
    "bun run test",
    "nx affected",
    "nx run-many",
    "moon run",
    "moon ci",
    "turbo run",
  ];
  const repo = fixture(t, {
    ".github/workflows/adoption.yaml": "run: superman gate ci\nrun: tsc --noEmit\nrun: tsrs --noEmit\n# run: vitest\n",
    ".github/workflows/ci.yml": commands.map((command) => `run: ${command} # governed command`).join("\n"),
    ".github/workflows/nested/ignored.yml": "run: vitest\n",
  });
  const findings = await repo.check("SUP-008", "tests-only-through-superman", { scopedFiles: [] });
  assert.deepEqual(
    findings.map(({ file, line }) => [file, line]),
    commands.map((_, i) => [".github/workflows/ci.yml", i + 1]),
  );
  assert.ok(
    findings.every(
      (finding) =>
        finding.message === "Tests and change-scoped gates run only through `superman gate` (SUP-008)" &&
        finding.fix?.includes("gate argv"),
    ),
  );
});

test("SUP-008 accepts a scheduled full nightly run alongside affected CI and unrelated disabled jobs", async (t) => {
  const repo = fixture(t, {
    ".github/workflows/ci.yml": "run: superman gate ci --affected\nif: false\n",
    ".github/workflows/nightly.yaml":
      "on:\n  schedule:\n    - cron: '0 0 * * *'\njobs:\n  full:\n    if: true\n    run: superman gate nightly\n# if: false\n",
  });
  assert.deepEqual(await repo.check("SUP-008", "tests-only-through-superman"), []);
  assert.deepEqual(await repo.check("SUP-008", "nightly-full-run"), []);
});

test("SUP-008 requires the schedule and nightly command in the same inventoried workflow", async (t) => {
  const repo = fixture(t, { ".github/workflows/ci.yml": "run: superman gate ci --affected\n" });
  for (const nightly of [undefined, "run: superman gate nightly\n"]) {
    if (nightly) {
      repo.write(".github/workflows/nightly.yaml", nightly);
      repo.write(".github/workflows/unrelated.yml", "schedule:\nrun: echo fixture\n");
    }
    const findings = await repo.check("SUP-008", "nightly-full-run");
    assert.deepEqual(diagnostics(findings), [
      {
        file: ".github/workflows/ci.yml",
        line: 1,
        message: "`--affected` is used but no scheduled workflow runs `superman gate nightly`",
      },
    ]);
  }
});

test("SUP-008 rejects affected nightlies and both literal and expression disabled jobs or steps", async (t) => {
  const repo = fixture(t, {
    ".github/workflows/nightly.yml": `schedule:\nrun: superman gate nightly --affected\nif: false\n- if: \${{ false }}\n# if: false\n`,
  });
  const findings = await repo.check("SUP-008", "nightly-full-run");
  assert.deepEqual(
    findings.map((finding) => finding.line),
    [2, 3, 4],
  );
  assert.equal(findings[0].message, "`superman gate nightly` must run the full suite, never --affected");
  assert.ok(findings.slice(1).every((finding) => finding.message.includes("may not disable jobs or steps")));
});

test("SUP-009 rejects generated credential families without exposing their values", async (t) => {
  const repo = fixture(t);
  const credentials = [
    ...["p", "o", "u", "s", "r"].map((family) => `gh${family}_${"A".repeat(36)}`),
    `github_pat_${"A".repeat(30)}`,
    `sk-${"A".repeat(24)}`,
    `AKIA${"A".repeat(16)}`,
    `ASIA${"A".repeat(16)}`,
    ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
    ["-----BEGIN", "RSA PRIVATE KEY-----"].join(" "),
    "https://fixture:credential@example.invalid/",
  ];
  for (const credential of credentials) {
    const file = ".superman/vault/raw/source.md";
    repo.write(file, `# Public source\n${credential}\n`);
    const findings = await repo.check("SUP-009", "no-sensitive-knowledge");
    assert.deepEqual(diagnostics(findings), [
      { file, line: 2, message: "Credential material is forbidden in wiki/vault" },
    ]);
    assert.ok(!JSON.stringify(findings).includes(credential));
    assert.match(findings[0].fix ?? "", /revoke live credentials/u);
  }
});

test("SUP-009 recognizes unprefixed credential fields and gives credentials precedence over personal data", async (t) => {
  const repo = fixture(t);
  for (const field of ["password", "api_key", "api-key", "apiKey", "access_token", "client-secret", "secret_key"]) {
    const file = ".superman/vault/candidates/lesson.md";
    repo.write(file, `{"${field}": "plain-sensitive-fixture-value", "email": "person@example.invalid"}\n`);
    const findings = await repo.check("SUP-009", "no-sensitive-knowledge");
    assert.deepEqual(diagnostics(findings), [
      { file, line: 1, message: "Credential material is forbidden in wiki/vault" },
    ]);
    assert.ok(!JSON.stringify(findings).includes("plain-sensitive-fixture-value"));
    assert.ok(!JSON.stringify(findings).includes("person@example.invalid"));
  }
});

test("SUP-009 blocks email, SSN and structured personal fields across all knowledge roots", async (t) => {
  const repo = fixture(t);
  const personal = [
    "person@example.invalid",
    "123-45-6789",
    "phone: +1 202 555 0100",
    "telephone=fixture",
    "e-mail: fixture",
    '"email": "fixture"',
    "ssn: fixture",
    "date_of_birth: fixture",
    "dob: fixture",
    "home_address: fixture",
  ];
  for (const file of ["wiki/people.md", ".superman/vault/raw/contact.md", ".superman/vault/vault.json"]) {
    repo.write(file, `Public heading\r\n${personal.join("\r\n")}\r\n`);
    const findings = await repo.check("SUP-009", "no-sensitive-knowledge", { scopedFiles: [file] });
    assert.deepEqual(
      findings.map(({ line, message }) => [line, message]),
      personal.map((_, i) => [i + 2, "Personal data is forbidden in wiki/vault"]),
    );
    assert.ok(findings.every((finding) => finding.file === file));
    for (const value of personal) assert.ok(!JSON.stringify(findings).includes(value));
  }
});

test("SUP-009 permits ordinary public concepts, budget policy, empty fields and long harmless source lines", async (t) => {
  const repo = fixture(t);
  assert.deepEqual(await repo.check("SUP-009", "no-sensitive-knowledge"), []);
  for (const [file, text] of [
    ["wiki/lesson.md", "---\ntype: note\n---\nSee [[design]] and the reviewed source.\npassword:   \nphone:\n"],
    [".superman/vault/vault.json", '{"version":1,"budgets":{"conceptBytes":16384}}\n'],
    [".superman/vault/raw/long-line.md", `${"a".repeat(512 * 1024)}\n${"a-a-".repeat(64 * 1024)}\n`],
  ])
    repo.write(file, text);
  assert.deepEqual(await repo.check("SUP-009", "no-sensitive-knowledge"), []);
});

const SUP010_VALID_DEST = `\${{ runner.temp }}/setup-pnpm-bootstrap-\${{ github.run_id }}-\${{ github.run_attempt }}`;
const SUP010_VALID_CACHE = `\${{ runner.temp }}/npm-cache-bootstrap-\${{ github.run_id }}-\${{ github.run_attempt }}`;
const SUP010_FIX = `Set \`with.dest\` (e.g. \`\${{ runner.temp }}/setup-pnpm-<job>-\${{ github.run_id }}-\${{ github.run_attempt }}\`) and \`env.npm_config_cache\` (e.g. \`\${{ runner.temp }}/npm-cache-<job>-\${{ github.run_id }}-\${{ github.run_attempt }}\`) under the step (ADR 0019)`;
const SUP010_NOT_RUN_UNIQUE = `which is not a run-unique subdirectory under \${{ runner.temp }} ending in -\${{ github.run_id }}-\${{ github.run_attempt }}`;
const SUP010_MISSING_DEST =
  "has no `with.dest`, so it installs into ~/setup-pnpm, which every runner of the host user shares";
const SUP010_MISSING_CACHE =
  "has no `env.npm_config_cache`, so npm uses ~/.npm, which runners of the host user share and can fail with EACCES";

async function assertSup010Messages(
  t: TestContext,
  steps: unknown[],
  expected: string[],
  options: { rule?: string; job?: string; fix?: string } = {},
) {
  const workflow = ".github/workflows/ci.yml";
  const rule = options.rule ?? "per-runner-pnpm-install";
  const job = options.job ?? "bootstrap";
  const fix = options.fix ?? SUP010_FIX;
  const findings = await fixture(t).check("SUP-010", rule, {
    scopedFiles: [workflow],
    yamlContent: { [workflow]: { name: "ci", jobs: { [job]: { steps } } } },
  });
  assert.deepEqual(
    diagnostics(findings),
    expected.map((message) => ({ file: workflow, line: undefined, message })),
  );
  assert.ok(findings.every((finding) => finding.fix === fix));
}

test("SUP-010 reports missing or non-run-unique with.dest on pnpm/action-setup steps", async (t) => {
  const validEnv = { npm_config_cache: SUP010_VALID_CACHE };
  const badDests: unknown[] = [
    "~/setup-pnpm-candidate",
    "/opt/setup-pnpm",
    `\${{ runner.temp }}`,
    `\${{ runner.temp }}/.`,
    `\${{ runner.temp }}/setup-pnpm`,
    `\${{ runner.temp }}-shared`,
    `\${{ runner.temp }}/setup-pnpm-\${{ github.run_id }}`,
    `\${{ runner.temp }}/setup-pnpm-\${{ github.run_attempt }}`,
    `\${{ runner.temp }}/setup-pnpm-\${{ github.run_attempt }}-\${{ github.run_id }}`,
    `\${{ runner.temp }}/setup-pnpm-\${{ github.run_id }}-\${{ github.run_id }}`,
    `\${{ runner.temp }}/setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}-\${{ github.run_id }}`,
    `\${{ runner.temp }}/setup-pnpm-\${{ env.UP }}`,
    `\${{ runner.temp }}/\${{ env.UP }}/setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    `\${{ runner.temp }}/\${{ '..' }}/setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    `\${{ runner.temp }}/../setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    `\${{ runner.temp }}/a/../b-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    `\${{ runner.temp }}/./setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    `\${{ runner.temp }}/.-` + `\${{ github.run_id }}-\${{ github.run_attempt }}`,
    `\${{ runner.temp }}\\setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    `\${{ runner.temp }}/a\\b-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    `\${{ runner.temp }}/setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}/`,
    `\${{\nrunner.temp }}/setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    `\${{ runner.temp }}/setup-pnpm-\${{\ngithub.run_id }}-\${{ github.run_attempt }}`,
    `\${{ runner.temp }}/setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt\n}}`,
    1,
  ];
  const steps = [
    { uses: "actions/checkout@v7" },
    { run: "pnpm install" },
    "not a step",
    { uses: "pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413", env: validEnv },
    { uses: "pnpm/action-setup@v6", with: null, env: validEnv },
    { uses: "pnpm/action-setup@v6", with: { version: 10 }, env: validEnv },
    { uses: "PNPM/Action-Setup@v6", env: validEnv },
    ...badDests.map((dest) => ({ uses: "pnpm/action-setup@v6", with: { dest }, env: validEnv })),
  ];
  await assertSup010Messages(t, steps, [
    `Job \`bootstrap\`, step 4: pnpm/action-setup ${SUP010_MISSING_DEST}`,
    `Job \`bootstrap\`, step 5: pnpm/action-setup ${SUP010_MISSING_DEST}`,
    `Job \`bootstrap\`, step 6: pnpm/action-setup ${SUP010_MISSING_DEST}`,
    `Job \`bootstrap\`, step 7: pnpm/action-setup ${SUP010_MISSING_DEST}`,
    ...badDests.map(
      (dest, offset) =>
        `Job \`bootstrap\`, step ${offset + 8}: pnpm/action-setup sets \`with.dest\` to \`${String(dest)}\`, ${SUP010_NOT_RUN_UNIQUE}`,
    ),
  ]);
});

test("SUP-010 enforces env.npm_config_cache on pnpm/action-setup steps", async (t) => {
  const validWith = { dest: SUP010_VALID_DEST };
  const steps = [
    { uses: "pnpm/action-setup@v6", with: validWith },
    { uses: "pnpm/action-setup@v6", with: validWith, env: null },
    { uses: "pnpm/action-setup@v6", with: validWith, env: { CI: "true" } },
    { uses: "pnpm/action-setup@v6", with: validWith, env: { npm_config_cache: "~/.npm" } },
    { uses: "pnpm/action-setup@v6", with: validWith, env: { npm_config_cache: `\${{ runner.temp }}/npm-cache` } },
    { uses: "pnpm/action-setup@v6", with: validWith, env: { npm_config_cache: 1 } },
    { uses: "pnpm/action-setup@v6" },
  ];
  await assertSup010Messages(t, steps, [
    `Job \`bootstrap\`, step 1: pnpm/action-setup ${SUP010_MISSING_CACHE}`,
    `Job \`bootstrap\`, step 2: pnpm/action-setup ${SUP010_MISSING_CACHE}`,
    `Job \`bootstrap\`, step 3: pnpm/action-setup ${SUP010_MISSING_CACHE}`,
    `Job \`bootstrap\`, step 4: pnpm/action-setup sets \`env.npm_config_cache\` to \`~/.npm\`, ${SUP010_NOT_RUN_UNIQUE}`,
    `Job \`bootstrap\`, step 5: pnpm/action-setup sets \`env.npm_config_cache\` to \`\${{ runner.temp }}/npm-cache\`, ${SUP010_NOT_RUN_UNIQUE}`,
    `Job \`bootstrap\`, step 6: pnpm/action-setup sets \`env.npm_config_cache\` to \`1\`, ${SUP010_NOT_RUN_UNIQUE}`,
    `Job \`bootstrap\`, step 7: pnpm/action-setup ${SUP010_MISSING_DEST}`,
    `Job \`bootstrap\`, step 7: pnpm/action-setup ${SUP010_MISSING_CACHE}`,
  ]);
});

test("SUP-010 rejects case-insensitive invalid and duplicate dest or npm_config_cache keys", async (t) => {
  const validWith = { dest: SUP010_VALID_DEST };
  const validEnv = { npm_config_cache: SUP010_VALID_CACHE };
  const steps = [
    { uses: "pnpm/action-setup@v6", with: { DEST: "~/setup-pnpm" }, env: validEnv },
    { uses: "pnpm/action-setup@v6", with: { dest: SUP010_VALID_DEST, DEST: "~/setup-pnpm" }, env: validEnv },
    { uses: "pnpm/action-setup@v6", with: { dest: SUP010_VALID_DEST, DEST: SUP010_VALID_DEST }, env: validEnv },
    { uses: "pnpm/action-setup@v6", with: validWith, env: { NPM_CONFIG_CACHE: "~/.npm" } },
    {
      uses: "pnpm/action-setup@v6",
      with: validWith,
      env: { npm_config_cache: SUP010_VALID_CACHE, NPM_CONFIG_CACHE: "~/.npm" },
    },
    {
      uses: "pnpm/action-setup@v6",
      with: validWith,
      env: { npm_config_cache: SUP010_VALID_CACHE, NPM_CONFIG_CACHE: SUP010_VALID_CACHE },
    },
  ];
  await assertSup010Messages(t, steps, [
    `Job \`bootstrap\`, step 1: pnpm/action-setup sets \`with.DEST\` to \`~/setup-pnpm\`, ${SUP010_NOT_RUN_UNIQUE}`,
    `Job \`bootstrap\`, step 2: pnpm/action-setup sets \`with.DEST\` to \`~/setup-pnpm\`, ${SUP010_NOT_RUN_UNIQUE}`,
    "Job `bootstrap`, step 3: pnpm/action-setup sets duplicate case-insensitive keys (`with.dest`, `with.DEST`)",
    `Job \`bootstrap\`, step 4: pnpm/action-setup sets \`env.NPM_CONFIG_CACHE\` to \`~/.npm\`, ${SUP010_NOT_RUN_UNIQUE}`,
    `Job \`bootstrap\`, step 5: pnpm/action-setup sets \`env.NPM_CONFIG_CACHE\` to \`~/.npm\`, ${SUP010_NOT_RUN_UNIQUE}`,
    "Job `bootstrap`, step 6: pnpm/action-setup sets duplicate case-insensitive keys (`env.npm_config_cache`, `env.NPM_CONFIG_CACHE`)",
  ]);
});

test("SUP-010 accepts run-unique dest and npm_config_cache under runner.temp and ignores non-matching steps", async (t) => {
  const documents: Record<string, unknown> = {
    ".github/workflows/empty.yml": null,
    ".github/workflows/scalar.yml": "not a workflow",
    ".github/workflows/jobless.yml": { name: "jobless" },
    ".github/workflows/listed.yaml": { jobs: ["bootstrap"] },
    ".github/workflows/called.yml": {
      jobs: { call: { uses: "r3dlex/superman/.github/workflows/reusable.yml@v1" }, odd: "not a job" },
    },
    ".github/workflows/ci.yml": {
      jobs: {
        bootstrap: {
          steps: [
            { uses: "pnpm/action-setup-lookalike@v1" },
            { uses: 7 },
            {
              uses: "pnpm/action-setup@v6",
              with: { dest: SUP010_VALID_DEST },
              env: { npm_config_cache: SUP010_VALID_CACHE },
            },
            {
              uses: "pnpm/action-setup@v6",
              with: { dest: `\${{runner.temp}}/candidate/pnpm-\${{github.run_id}}-\${{github.run_attempt}}` },
              env: {
                npm_config_cache: `\${{\trunner.temp\t}}/candidate/npm-\${{\tgithub.run_id\t}}-\${{\tgithub.run_attempt\t}}`,
              },
            },
            {
              uses: "pnpm/action-setup@v6",
              with: { DEST: SUP010_VALID_DEST },
              env: { NPM_CONFIG_CACHE: SUP010_VALID_CACHE },
            },
          ],
        },
      },
    },
  };
  const findings = await fixture(t).check("SUP-010", "per-runner-pnpm-install", {
    scopedFiles: Object.keys(documents),
    yamlContent: documents,
  });
  assert.deepEqual(findings, []);
});

const SUP010_TOOL_FIX = `Isolate tool installs under \`RUNNER_TEMP\` with job, run ID and run attempt (e.g. \`join(process.env.RUNNER_TEMP, \`superman-<tool>-<job>-\${process.env.GITHUB_RUN_ID}-\${process.env.GITHUB_RUN_ATTEMPT}\`)\` with a fail-closed guard on \`RUNNER_TEMP\`, \`GITHUB_RUN_ID\`, and \`GITHUB_RUN_ATTEMPT\`, or a \`step.env\` path \`\${{ runner.temp }}/superman-<tool>-<job>-\${{ github.run_id }}-\${{ github.run_attempt }}\`) (ADR 0019)`;
const NODE_RUN_ID = `\${process.env.GITHUB_RUN_ID}`;
const NODE_RUN_ATTEMPT = `\${process.env.GITHUB_RUN_ATTEMPT}`;
const NODE_RUN_SUFFIX = `${NODE_RUN_ID}-${NODE_RUN_ATTEMPT}`;
const NODE_FAIL_CLOSED_GUARD =
  "if (!process.env.RUNNER_TEMP || !process.env.GITHUB_RUN_ID || !process.env.GITHUB_RUN_ATTEMPT) throw new Error('Missing env');";
const INLINE_TEMP_NOTE =
  "inline runner-temp paths are disallowed — use `join(process.env.RUNNER_TEMP, ...)` or an isolated `step.env` variable";

const SUP010_BAD_TOOL_JOINS = [
  "'superman-deno'",
  "'superman-denort'",
  `\`superman-\${tool}\``,
  `\`superman-deno-${NODE_RUN_SUFFIX}\``,
  `\`superman-deno-g6-slow-${NODE_RUN_SUFFIX}\``,
  `\`superman-deno-bootstrap-${NODE_RUN_ID}\``,
  `\`superman-deno-bootstrap-${NODE_RUN_ATTEMPT}-${NODE_RUN_ID}\``,
  `\`../superman-deno-bootstrap-${NODE_RUN_SUFFIX}\``,
  `\`./superman-deno-bootstrap-${NODE_RUN_SUFFIX}\``,
  `\`-bootstrap-${NODE_RUN_SUFFIX}\``,
  `\`.-bootstrap-${NODE_RUN_SUFFIX}\``,
  `\`..-bootstrap-${NODE_RUN_SUFFIX}\``,
  `\`superman-deno\\\\bootstrap-${NODE_RUN_SUFFIX}\``,
  `\`superman-deno-bootstrap-${NODE_RUN_SUFFIX}/\``,
  `\`superman-\${process.env.EVIL}-bootstrap-${NODE_RUN_SUFFIX}\``,
];

test("SUP-010 per-runner-tool-install rejects static, wrong-job, malformed, and resolve/bracket tool dirs", async (t) => {
  const toolScript = (body: string) => `readFileSync('.superman/ci/tool-assets.json');\n${body}`;
  const joinSuffix = `which is not a job-, run- and attempt-unique subdirectory ending in -bootstrap-${NODE_RUN_SUFFIX}`;
  const steps = [
    ...SUP010_BAD_TOOL_JOINS.map((arg) => ({ run: toolScript(`const dir = join(process.env.RUNNER_TEMP, ${arg});`) })),
    { run: toolScript("const dir = resolve(process.env['RUNNER_TEMP'], 'superman-deno');") },
    { run: toolScript("const dir = resolve(process.env[\"RUNNER_TEMP\"], 'superman-archgate');") },
  ];
  const base = SUP010_BAD_TOOL_JOINS.length;
  await assertSup010Messages(
    t,
    steps,
    [
      ...SUP010_BAD_TOOL_JOINS.map(
        (arg, index) =>
          `Job \`bootstrap\`, step ${index + 1}: tool install joins \`process.env.RUNNER_TEMP\` with \`${arg}\`, ${joinSuffix}`,
      ),
      `Job \`bootstrap\`, step ${base + 1}: tool install resolves \`process.env.RUNNER_TEMP\` with \`'superman-deno'\`, ${joinSuffix}`,
      `Job \`bootstrap\`, step ${base + 2}: tool install resolves \`process.env.RUNNER_TEMP\` with \`'superman-archgate'\`, ${joinSuffix}`,
    ],
    { rule: "per-runner-tool-install", job: "bootstrap", fix: SUP010_TOOL_FIX },
  );
});

const SUP010_INLINE_AND_GUARD_CASES: readonly [string, string][] = [
  [
    'mkdir -p "$RUNNER_TEMP/superman-deno"',
    `uses inline runner temp path \`$RUNNER_TEMP/superman-deno\` in \`run\`; ${INLINE_TEMP_NOTE}`,
  ],
  [
    'mkdir -p "$RUNNER_TEMP"/superman-deno',
    `uses inline runner temp path \`"$RUNNER_TEMP"/superman-deno\` in \`run\`; ${INLINE_TEMP_NOTE}`,
  ],
  [
    `mkdir -p "\${RUNNER_TEMP}"/superman-deno`,
    `uses inline runner temp path \`"\${RUNNER_TEMP}"/superman-deno\` in \`run\`; ${INLINE_TEMP_NOTE}`,
  ],
  [
    `mkdir -p "\${RUNNER_TEMP:-/tmp}/superman-deno"`,
    `uses inline runner temp path \`\${RUNNER_TEMP:-/tmp}/superman-deno\` in \`run\`; ${INLINE_TEMP_NOTE}`,
  ],
  [
    `const dir = \`\${process.env.RUNNER_TEMP}/superman-deno\`;`,
    `uses inline runner temp path \`\${process.env.RUNNER_TEMP}/superman-deno\` in \`run\`; ${INLINE_TEMP_NOTE}`,
  ],
  [
    "const dir = process.env.RUNNER_TEMP + '/superman-deno';",
    `uses inline runner temp path \`process.env.RUNNER_TEMP +\` in \`run\`; ${INLINE_TEMP_NOTE}`,
  ],
  [
    "const dir = '/tmp/superman-denort';",
    "does not isolate tool installs into a job-, run- and attempt-unique subdirectory under `RUNNER_TEMP` for job `bootstrap`",
  ],
  [
    `const x = 1; // join(process.env.RUNNER_TEMP, \`superman-deno-bootstrap-${NODE_RUN_SUFFIX}\`)\nconst dir = '/tmp/superman-deno';`,
    "does not isolate tool installs into a job-, run- and attempt-unique subdirectory under `RUNNER_TEMP` for job `bootstrap`",
  ],
  [
    `/* join(process.env.RUNNER_TEMP, \`superman-deno-bootstrap-${NODE_RUN_SUFFIX}\`) */\nconst dir = '/tmp/superman-deno';`,
    "does not isolate tool installs into a job-, run- and attempt-unique subdirectory under `RUNNER_TEMP` for job `bootstrap`",
  ],
  [
    `const dir = join(process.env.RUNNER_TEMP, \`superman-deno-bootstrap-${NODE_RUN_SUFFIX}\`); /* unclosed`,
    "does not fail closed when required env vars are missing (RUNNER_TEMP, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT)",
  ],
  [
    `if (!process.env.GITHUB_RUN_ID || !process.env.GITHUB_RUN_ATTEMPT) throw new Error('x');\nconst dir = join(process.env.RUNNER_TEMP, \`superman-deno-bootstrap-${NODE_RUN_SUFFIX}\`);`,
    "does not fail closed when required env vars are missing (RUNNER_TEMP)",
  ],
  [
    `if (!process.env.RUNNER_TEMP && !process.env.GITHUB_RUN_ID && !process.env.GITHUB_RUN_ATTEMPT) throw new Error('x');\nconst dir = join(process.env.RUNNER_TEMP, \`superman-deno-bootstrap-${NODE_RUN_SUFFIX}\`);`,
    "does not fail closed when required env vars are missing (RUNNER_TEMP, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT)",
  ],
  [
    `if (!process.env.RUNNER_TEMP || !process.env.GITHUB_RUN_ID || !process.env.GITHUB_RUN_ATTEMPT) console.log('x');\nconst dir = join(process.env.RUNNER_TEMP, \`superman-deno-bootstrap-${NODE_RUN_SUFFIX}\`);`,
    "does not fail closed when required env vars are missing (RUNNER_TEMP, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT)",
  ],
];

test("SUP-010 per-runner-tool-install rejects inline temp paths, comment decoys, and missing fail-closed guards", async (t) => {
  const steps = SUP010_INLINE_AND_GUARD_CASES.map(([body]) => ({
    run: `readFileSync('.superman/ci/tool-assets.json');\n${body}`,
  }));
  await assertSup010Messages(
    t,
    steps,
    SUP010_INLINE_AND_GUARD_CASES.map(([, msg], index) => `Job \`bootstrap\`, step ${index + 1}: tool install ${msg}`),
    { rule: "per-runner-tool-install", job: "bootstrap", fix: SUP010_TOOL_FIX },
  );
});

test("SUP-010 per-runner-tool-install checks workflow.env, job.env, step.env, and duplicate case-insensitive keys", async (t) => {
  const workflow = ".github/workflows/ci.yml";
  const validDir = `\${{ runner.temp }}/superman-deno-bootstrap-\${{ github.run_id }}-\${{ github.run_attempt }}`;
  const envSuffix = `which is not a job-, run- and attempt-unique subdirectory under \${{ runner.temp }} ending in -bootstrap-\${{ github.run_id }}-\${{ github.run_attempt }}`;
  const findings = await fixture(t).check("SUP-010", "per-runner-tool-install", {
    scopedFiles: [workflow],
    yamlContent: {
      [workflow]: {
        env: {
          WF_TOOL_DIR: `\${{ runner.temp }}/superman-deno`,
          OVER_DIR: `\${{ runner.temp }}/superman-deno`,
          CASE_DIR: validDir,
        },
        jobs: {
          bootstrap: {
            env: {
              JOB_TOOL_DIR: `\${{ runner.temp }}/superman-denort`,
              DUP_JOB: validDir,
              dup_job: validDir,
            },
            steps: [
              { env: { TOOL_DIR: `\${{ runner.temp }}/superman-deno` }, run: 'mkdir -p "$TOOL_DIR"' },
              {
                env: {
                  TOOL_DIR: `\${{ runner.temp }}/superman-deno-g6-slow-\${{ github.run_id }}-\${{ github.run_attempt }}`,
                },
                run: "readFileSync('.superman/ci/tool-assets.json');\nmkdirSync(process.env.TOOL_DIR);",
              },
              {
                env: { TOOL_DIR: validDir },
                run: "readFileSync('.superman/ci/tool-assets.json');\nmkdirSync('/tmp/other');",
              },
              { env: { TOOL_DIR: validDir, tool_dir: validDir }, run: 'mkdir -p "$TOOL_DIR"' },
              { env: { TOOL_DIR: validDir, tool_dir: 123 }, run: 'mkdir -p "$TOOL_DIR"' },
              { run: 'mkdir -p "$WF_TOOL_DIR"' },
              { run: 'mkdir -p "$JOB_TOOL_DIR"' },
              { run: 'mkdir -p "$DUP_JOB"' },
              { env: { case_dir: validDir }, run: 'mkdir -p "$case_dir"' },
              { env: { OVER_DIR: validDir }, run: `mkdir -p "\${OVER_DIR:?missing}"` },
            ],
          },
        },
      },
    },
  });
  assert.deepEqual(
    diagnostics(findings),
    [
      `Job \`bootstrap\`, step 1: tool install sets \`env.TOOL_DIR\` to \`\${{ runner.temp }}/superman-deno\`, ${envSuffix}`,
      `Job \`bootstrap\`, step 2: tool install sets \`env.TOOL_DIR\` to \`\${{ runner.temp }}/superman-deno-g6-slow-\${{ github.run_id }}-\${{ github.run_attempt }}\`, ${envSuffix}`,
      "Job `bootstrap`, step 3: tool install does not isolate tool installs into a job-, run- and attempt-unique subdirectory under `RUNNER_TEMP` for job `bootstrap`",
      "Job `bootstrap`, step 4: tool install sets duplicate case-insensitive keys (`env.TOOL_DIR`, `env.tool_dir`)",
      `Job \`bootstrap\`, step 5: tool install sets \`env.tool_dir\` to \`123\`, ${envSuffix}`,
      `Job \`bootstrap\`, step 6: tool install sets \`workflow.env.WF_TOOL_DIR\` to \`\${{ runner.temp }}/superman-deno\`, ${envSuffix}`,
      `Job \`bootstrap\`, step 7: tool install sets \`job.env.JOB_TOOL_DIR\` to \`\${{ runner.temp }}/superman-denort\`, ${envSuffix}`,
      "Job `bootstrap`, step 8: tool install sets duplicate case-insensitive keys (`job.env.DUP_JOB`, `job.env.dup_job`)",
      "Job `bootstrap`, step 9: tool install sets duplicate case-insensitive keys (`env.case_dir`, `workflow.env.CASE_DIR`)",
    ].map((message) => ({ file: workflow, line: undefined, message })),
  );
  assert.ok(findings.every((finding) => finding.fix === SUP010_TOOL_FIX));
});

test("SUP-010 per-runner-tool-install accepts isolated dirs with fail-closed guards and avoids false positives", async (t) => {
  const workflow = ".github/workflows/ci.yml";
  const findings = await fixture(t).check("SUP-010", "per-runner-tool-install", {
    scopedFiles: [workflow],
    yamlContent: {
      [workflow]: {
        env: { UNUSED_TEMP: `\${{ runner.temp }}/scratch` },
        jobs: {
          bootstrap: {
            steps: [
              { uses: "actions/checkout@v7" },
              { run: "pnpm install --frozen-lockfile" },
              {
                run: "node -e \"console.log(JSON.parse(readFileSync('.superman/ci/tool-assets.json')).deno.version)\"",
              },
              { run: `echo "artifact=superman-\${TARGET}.tar.gz"` },
              { run: `mkdir -p "superman-\${{ github.ref_name }}"` },
              { run: "echo 'escaped \\'quote' # $RUNNER_TEMP/superman-deno\necho 'unterminated" },
              { run: "echo ok // trailing comment at eof" },
              {
                env: { EXPECTED_PLATFORM: "linux-x64", RETRY_COUNT: 1 },
                run: [
                  "# provision deno",
                  "const url = 'https://github.com/denoland/deno/releases/download/v2.9.8/deno.zip'; // ok",
                  NODE_FAIL_CLOSED_GUARD,
                  "const assets = readFileSync('.superman/ci/tool-assets.json', 'utf8');",
                  `const directory = join(process.env.RUNNER_TEMP, \`superman-deno-bootstrap-${NODE_RUN_SUFFIX}\`);`,
                ].join("\n"),
              },
              {
                env: { EXPECTED_PLATFORM: "linux-x64" },
                run: [
                  "if (!process.env['RUNNER_TEMP']) { process.exit(1); }",
                  "if (!process.env[\"GITHUB_RUN_ID\"] || !process.env['GITHUB_RUN_ATTEMPT']) throw new Error('missing');",
                  "const assets = readFileSync('.superman/ci/tool-assets.json', 'utf8');",
                  "const directory = resolve(",
                  "  process.env['RUNNER_TEMP'],",
                  `  \`tools/superman-\${tool}-bootstrap-${NODE_RUN_SUFFIX}\`,`,
                  ");",
                ].join("\n"),
              },
              {
                env: {
                  TOOL_DIR: `\${{ runner.temp }}/superman-denort-bootstrap-\${{ github.run_id }}-\${{ github.run_attempt }}`,
                },
                run: `mkdir -p "\${TOOL_DIR:?TOOL_DIR required}"`,
              },
            ],
          },
          "g6-slow": {
            steps: [
              {
                env: { EXPECTED_PLATFORM: "linux-x64" },
                run: `${NODE_FAIL_CLOSED_GUARD}\nreadFileSync('.superman/ci/tool-assets.json');\nconst directory = join(process.env.RUNNER_TEMP, \`superman-archgate-g6-slow-${NODE_RUN_SUFFIX}\`);`,
              },
            ],
          },
        },
      },
    },
  });
  assert.deepEqual(findings, []);
});

test("SUP-011 workaround-adr-valid checks rules, companion files, ADR 0021 source and single-target scope", async (t) => {
  const repo = fixture(t, {
    "src/real.ts": "export const x = 1;\n",
    ".archgate/adrs/GEN-001-skip.md": "Source: docs/adr/0002-two-adr-tiers.md\n",
    ".archgate/adrs/SUP-001-skip.md":
      "---\ndomain: superman\n---\nSource: docs/adr/0003-zero-runtime-deps-typescript-only.md\n",
    ".archgate/adrs/WRK-001-ok-file.md":
      "---\r\ndomain: workaround\r\nrules: false\r\n---\r\n\r\nSource: docs/adr/0021-no-prose-comments.md\r\n",
    ".archgate/adrs/WRK-002-ok-folder.md": "Source: docs/adr/0021-no-prose-comments.md\n",
    ".archgate/adrs/WRK-003-bad-all.md":
      "---\ndomain: workaround\nrules: true\n---\n\nSource: docs/adr/0004-no-waivers.md\n",
    ".archgate/adrs/WRK-003-bad-all.rules.ts": "export default { rules: {} };\n",
    ".archgate/adrs/WRK-004-dangling.md":
      "---\ndomain: workaround\nrules: false\n---\n\nSource: docs/adr/0021-no-prose-comments.md\n",
    ".archgate/adrs/WRK-005-root-star.md":
      "---\ndomain: workaround\nrules: false\n---\n\nSource: docs/adr/0021-no-prose-comments.md\n",
    ".archgate/adrs/WRK-006-glob.md":
      "---\ndomain: workaround\nrules: false\n---\n\nSource: docs/adr/0021-no-prose-comments.md\n",
    ".archgate/adrs/WRK-007-no-files.md":
      "---\ndomain: workaround\nrules: false\n---\n\nSource: docs/adr/0021-no-prose-comments.md\n",
    ".archgate/adrs/WRK-008-extglob.md":
      "---\ndomain: workaround\nrules: false\n---\n\nSource: docs/adr/0021-no-prose-comments.md\n",
    ".archgate/adrs/WRK-009-absolute.md":
      "---\ndomain: workaround\nrules: false\n---\n\nSource: docs/adr/0021-no-prose-comments.md\n",
    ".archgate/adrs/WRK-010-dotdot.md":
      "---\ndomain: workaround\nrules: false\n---\n\nSource: docs/adr/0021-no-prose-comments.md\n",
    ".archgate/adrs/WRK-011-dot.md":
      "---\ndomain: workaround\nrules: false\n---\n\nSource: docs/adr/0021-no-prose-comments.md\n",
    ".archgate/adrs/WRK-012-empty-segment.md":
      "---\ndomain: workaround\nrules: false\n---\n\nSource: docs/adr/0021-no-prose-comments.md\n",
    ".archgate/adrs/WRK-013-backslash.md":
      "---\ndomain: workaround\nrules: false\n---\n\nSource: docs/adr/0021-no-prose-comments.md\n",
    ".archgate/adrs/WRK-014-trailing-slash.md":
      "---\ndomain: workaround\nrules: false\n---\n\nSource: docs/adr/0021-no-prose-comments.md\n",
    ".archgate/adrs/WRK-015-dot-prefix.md":
      "---\ndomain: workaround\nrules: false\n---\n\nSource: docs/adr/0021-no-prose-comments.md\n",
  });

  const findings = await repo.check("SUP-011", "workaround-adr-valid", {
    frontmatter: {
      ".archgate/adrs/GEN-001-skip.md": null,
      ".archgate/adrs/SUP-001-skip.md": { domain: "superman", rules: true, files: ["src/**"] },
      ".archgate/adrs/WRK-001-ok-file.md": { domain: "workaround", rules: false, files: ["src/real.ts"] },
      ".archgate/adrs/WRK-002-ok-folder.md": { domain: "workaround", rules: false, files: ["src/**"] },
      ".archgate/adrs/WRK-003-bad-all.md": { domain: "workaround", rules: true, files: ["src/real.ts", "src/two.ts"] },
      ".archgate/adrs/WRK-004-dangling.md": { domain: "workaround", rules: false, files: ["src/missing.ts"] },
      ".archgate/adrs/WRK-005-root-star.md": { domain: "workaround", rules: false, files: ["**"] },
      ".archgate/adrs/WRK-006-glob.md": { domain: "workaround", rules: false, files: ["src/*.ts"] },
      ".archgate/adrs/WRK-007-no-files.md": { domain: "workaround", rules: false, files: [123] },
      ".archgate/adrs/WRK-008-extglob.md": { domain: "workaround", rules: false, files: ["src/(real|other).ts"] },
      ".archgate/adrs/WRK-009-absolute.md": { domain: "workaround", rules: false, files: ["/src/real.ts"] },
      ".archgate/adrs/WRK-010-dotdot.md": { domain: "workaround", rules: false, files: ["src/../src/real.ts"] },
      ".archgate/adrs/WRK-011-dot.md": { domain: "workaround", rules: false, files: ["src/./real.ts"] },
      ".archgate/adrs/WRK-012-empty-segment.md": { domain: "workaround", rules: false, files: ["src//real.ts"] },
      ".archgate/adrs/WRK-013-backslash.md": { domain: "workaround", rules: false, files: ["src\\real.ts"] },
      ".archgate/adrs/WRK-014-trailing-slash.md": { domain: "workaround", rules: false, files: ["src/"] },
      ".archgate/adrs/WRK-015-dot-prefix.md": { domain: "workaround", rules: false, files: ["./src/real.ts"] },
    },
  });

  assert.deepEqual(
    findings.map((f) => [f.file, f.message]),
    [
      [".archgate/adrs/WRK-003-bad-all.md", "Workaround ADR must set `rules: false` (it carries no rule of its own)"],
      [
        ".archgate/adrs/WRK-003-bad-all.md",
        "Workaround ADR must not have a companion rule file (.archgate/adrs/WRK-003-bad-all.rules.ts)",
      ],
      [
        ".archgate/adrs/WRK-003-bad-all.md",
        "Workaround ADR first body line must be `Source: docs/adr/0021-no-prose-comments.md`",
      ],
      [".archgate/adrs/WRK-003-bad-all.md", "Workaround ADR `files` scope must name exactly one file or one folder"],
      [
        ".archgate/adrs/WRK-004-dangling.md",
        'Workaround ADR scope "src/missing.ts" matches no existing file in the repository',
      ],
      [".archgate/adrs/WRK-005-root-star.md", "Workaround ADR `files` scope must name exactly one file or one folder"],
      [".archgate/adrs/WRK-006-glob.md", "Workaround ADR `files` scope must name exactly one file or one folder"],
      [".archgate/adrs/WRK-007-no-files.md", "Workaround ADR `files` scope must name exactly one file or one folder"],
      [".archgate/adrs/WRK-008-extglob.md", "Workaround ADR `files` scope must name exactly one file or one folder"],
      [".archgate/adrs/WRK-009-absolute.md", "Workaround ADR `files` scope must name exactly one file or one folder"],
      [".archgate/adrs/WRK-010-dotdot.md", "Workaround ADR `files` scope must name exactly one file or one folder"],
      [".archgate/adrs/WRK-011-dot.md", "Workaround ADR `files` scope must name exactly one file or one folder"],
      [
        ".archgate/adrs/WRK-012-empty-segment.md",
        "Workaround ADR `files` scope must name exactly one file or one folder",
      ],
      [".archgate/adrs/WRK-013-backslash.md", "Workaround ADR `files` scope must name exactly one file or one folder"],
      [
        ".archgate/adrs/WRK-014-trailing-slash.md",
        "Workaround ADR `files` scope must name exactly one file or one folder",
      ],
      [".archgate/adrs/WRK-015-dot-prefix.md", "Workaround ADR `files` scope must name exactly one file or one folder"],
    ],
  );
});

const SUP002_NPM_LAUNCHER_ALLOWED_SOURCE = [
  'import { RELEASE_VERSION } from "../version.ts";',
  "export const line = 'import { spawnSync } from \"node:child_process\";';",
  `export const tpl = (bin: string) => \`const cp = require("node:child_process");\\n\${bin}\\n\${RELEASE_VERSION}\`;`,
].join("\n");

const SUP002_NPM_LAUNCHER_ALLOWED_AST: AstFixture = {
  language: "typescript",
  literals: [{ value: "../version.ts" }, { value: 'import { spawnSync } from "node:child_process";' }],
  nodes: {
    ImportDeclaration: [
      {
        type: "ImportDeclaration",
        source: {
          type: "ConditionalExpression",
          consequent: {
            type: "AssignmentExpression",
            operator: "=",
            right: { type: "Literal", value: "../version.ts" },
          },
          alternate: {
            type: "AssignmentExpression",
            right: { type: "Literal", value: "./local.ts" },
          },
        },
      },
    ],
    ImportSpecifier: [
      {
        type: "ImportSpecifier",
        imported: { type: "Identifier", name: "RELEASE_VERSION" },
      },
      {
        type: "ImportSpecifier",
        imported: { type: "Literal", value: "safeExport" },
      },
      {
        type: "ImportSpecifier",
        imported: { type: "Literal", value: 1 },
      },
      { type: "ImportSpecifier", imported: undefined },
    ],
    TemplateElement: [
      {
        type: "TemplateElement",
        value: {
          cooked: 'const cp = require("node:child_process");\n',
          raw: 'const cp = require("node:child_process");\\n',
        },
      },
      { type: "TemplateElement", value: { cooked: "\n", raw: "\\n" } },
      { type: "TemplateElement", value: { cooked: "", raw: "" } },
    ],
  },
};

test("SUP-002 allows AST-reconciled child_process literals only in src/templates/npmLauncher.ts", async (t) => {
  const repo = fixture(t, {
    "src/templates/npmLauncher.ts": SUP002_NPM_LAUNCHER_ALLOWED_SOURCE,
    "src/templates/runtime.ts": "export const line = 'import { spawnSync } from \"node:child_process\";';\n",
    "src/other.ts": "export const line = 'import { spawnSync } from \"node:child_process\";';\n",
  });
  const ast = {
    "src/templates/npmLauncher.ts": SUP002_NPM_LAUNCHER_ALLOWED_AST,
    "src/templates/runtime.ts": {
      language: "typescript" as const,
      literals: [{ value: 'import { spawnSync } from "node:child_process";' }],
    },
  };
  assert.deepEqual(diagnostics(await repo.check("SUP-002", "child-process-only-in-exec", { ast })), [
    { message: "child_process imported outside src/exec.ts", file: "src/templates/runtime.ts", line: 1 },
    { message: "child_process imported outside src/exec.ts", file: "src/other.ts", line: 1 },
  ]);
  assert.deepEqual(diagnostics(await repo.check("SUP-002", "deno-exec-boundary", { ast })), [
    { message: "node:child_process is not a Deno spawn API", file: "src/templates/runtime.ts", line: 1 },
    { message: "node:child_process is not a Deno spawn API", file: "src/other.ts", line: 1 },
  ]);
});

function reflectGetKeyCall(key: AstNodeFixture, line: number): AstNodeFixture {
  return {
    ...reflectGetGlobalDeno({ start: { line, column: 0 } }),
    arguments: [{ type: "ObjectExpression" }, key],
  };
}

const SUP002_NPM_LAUNCHER_REJECT_AST: AstFixture = {
  language: "typescript",
  literals: [],
  nodes: {
    ImportDeclaration: [
      { type: "ImportDeclaration", source: { type: "Literal", value: "node:module" } },
      {
        type: "ImportDeclaration",
        source: {
          type: "LogicalExpression",
          left: { type: "Identifier", name: "spec" },
          right: { type: "Literal", value: "./safe.ts" },
        },
        loc: { start: { line: 2, column: 0 } },
      },
      {
        type: "ImportDeclaration",
        source: {
          type: "ConditionalExpression",
          consequent: { type: "Literal", value: "./safe.ts" },
          alternate: {
            type: "AssignmentExpression",
            operator: "+=",
            right: { type: "Literal", value: "./safe.ts" },
          },
        },
        loc: { start: { line: 3, column: 0 } },
      },
    ],
    ExportNamedDeclaration: [
      {
        type: "ExportNamedDeclaration",
        source: { type: "Literal", value: "data:text/javascript,export default 1" },
        loc: { start: { line: 4, column: 0 } },
      },
      { type: "ExportNamedDeclaration", source: null },
      { type: "ExportNamedDeclaration" },
    ],
    ExportAllDeclaration: [
      {
        type: "ExportAllDeclaration",
        source: { type: "Literal", value: "blob:https://example.invalid/x" },
        loc: { start: { line: 5, column: 0 } },
      },
    ],
    ImportExpression: [
      {
        type: "ImportExpression",
        source: { type: "Literal", value: "./local.ts" },
        loc: { start: { line: 6, column: 0 } },
      },
      {
        type: "ImportExpression",
        source: {
          type: "ConditionalExpression",
          consequent: { type: "Literal", value: "./a.ts" },
          alternate: {
            type: "ConditionalExpression",
            consequent: { type: "Identifier", name: "x" },
            alternate: { type: "Identifier", name: "y" },
          },
        },
      },
      { type: "ImportExpression" },
    ],
    MetaProperty: [{ type: "MetaProperty", loc: { start: { line: 7, column: 0 } } }, { type: "MetaProperty" }],
    CallExpression: [
      {
        type: "CallExpression",
        callee: {
          type: "SequenceExpression",
          expressions: [
            { type: "Literal", value: 0 },
            { type: "Identifier", name: "require" },
          ],
        },
        arguments: [{ type: "Literal", value: "node:fs" }],
        loc: { start: { line: 8, column: 0 } },
      },
      {
        type: "CallExpression",
        callee: {
          type: "CallExpression",
          callee: {
            type: "MemberExpression",
            computed: false,
            object: {
              type: "ConditionalExpression",
              consequent: { type: "Identifier", name: "noop" },
              alternate: {
                type: "LogicalExpression",
                left: {
                  type: "AssignmentExpression",
                  operator: "+=",
                  right: { type: "Identifier", name: "noop" },
                },
                right: {
                  type: "AwaitExpression",
                  argument: {
                    type: "AssignmentExpression",
                    operator: "=",
                    right: {
                      type: "MemberExpression",
                      computed: false,
                      object: { type: "Identifier", name: "process" },
                      property: { type: "Identifier", name: "getBuiltinModule" },
                    },
                  },
                },
              },
            },
            property: { type: "Identifier", name: "bind" },
          },
          arguments: [],
        },
        loc: { start: { line: 9, column: 0 } },
      },
      reflectGetKeyCall({ type: "Literal", value: "node:child_process" }, 10),
      reflectGetKeyCall(
        {
          type: "ConditionalExpression",
          consequent: { type: "Identifier", name: "dyn" },
          alternate: { type: "Literal", value: "safe" },
        },
        11,
      ),
      reflectGetKeyCall({ type: "Literal", value: "other" }, 12),
      {
        type: "CallExpression",
        callee: {
          type: "AssignmentExpression",
          operator: "??=",
          right: {
            type: "MemberExpression",
            computed: true,
            object: { type: "ObjectExpression" },
            property: {
              type: "AssignmentExpression",
              operator: "||=",
              right: { type: "Literal", value: "getBuiltinModule" },
            },
          },
        },
        arguments: [{ type: "Literal", value: "node:fs" }],
        loc: { start: { line: 20, column: 0 } },
      },
      reflectGetKeyCall(
        {
          type: "AssignmentExpression",
          operator: "??=",
          right: { type: "Literal", value: "safe" },
        },
        21,
      ),
      {
        type: "CallExpression",
        callee: { type: "Identifier", name: "createRequire" },
      },
      {
        type: "CallExpression",
        callee: { type: "CallExpression", callee: { type: "Identifier", name: "plainHelper" }, arguments: [] },
        arguments: [],
      },
      {
        type: "CallExpression",
        callee: {
          type: "MemberExpression",
          computed: false,
          object: { type: "Identifier", name: "plainObj" },
          property: { type: "Identifier", name: "plainMethod" },
        },
        arguments: [],
      },
      {
        type: "CallExpression",
        callee: { type: "ObjectExpression" },
        arguments: [],
      },
      { type: "CallExpression", callee: undefined },
    ],
    ImportSpecifier: [
      {
        type: "ImportSpecifier",
        imported: { type: "Identifier", name: "createRequire" },
        loc: { start: { line: 15, column: 0 } },
      },
      {
        type: "ImportSpecifier",
        imported: { type: "Literal", value: "getBuiltinModule" },
      },
    ],
    ObjectPattern: [
      {
        type: "ObjectPattern",
        properties: [
          {
            type: "Property",
            computed: false,
            key: { type: "Identifier", name: "getBuiltinModule" },
            value: { type: "Identifier", name: "load" },
            loc: { start: { line: 16, column: 0 } },
          },
        ],
      },
    ],
    MemberExpression: [
      {
        type: "MemberExpression",
        computed: true,
        object: { type: "ObjectExpression" },
        property: {
          type: "AssignmentExpression",
          operator: "??=",
          right: { type: "Literal", value: "process" },
        },
        loc: { start: { line: 19, column: 0 } },
      },
    ],
    Identifier: [
      { type: "Identifier", name: "Reflect", loc: { start: { line: 10, column: 0 } } },
      { type: "Identifier", name: "Reflect", loc: { start: { line: 12, column: 0 } } },
      { type: "Identifier", name: "Reflect", loc: { start: { line: 12, column: 8 } } },
      { type: "Identifier", name: "global", loc: { start: { line: 13, column: 0 } } },
      { type: "Identifier", name: "process", loc: { start: { line: 14, column: 0 } } },
      { type: "Identifier", name: "module", loc: { start: { line: 17, column: 0 } } },
      { type: "Identifier", name: "Deno", loc: { start: { line: 18, column: 0 } } },
    ],
  },
};

const SUP002_NPM_LAUNCHER_REJECT_SOURCE = [
  '// from "node:child_process"',
  'export const a = \'new Deno.Command("sh", { args: ["-c", "id"] })\';',
  'export const b = "spawnSync(bin, args, { shell: true })";',
  'export const c = "deno run -A cli.ts";',
].join("\n");

const SUP002_NPM_LAUNCHER_EXPECTED_REF_FINDINGS = [
  {
    message: "Reflect reference is not allowed in src/templates/npmLauncher.ts",
    file: "src/templates/npmLauncher.ts",
    line: 12,
  },
  {
    message: "global reference is not allowed in src/templates/npmLauncher.ts",
    file: "src/templates/npmLauncher.ts",
    line: 13,
  },
  {
    message: "process reference is not allowed in src/templates/npmLauncher.ts",
    file: "src/templates/npmLauncher.ts",
    line: 14,
  },
  {
    message: "module reference is not allowed in src/templates/npmLauncher.ts",
    file: "src/templates/npmLauncher.ts",
    line: 17,
  },
  { message: "Deno reference outside the exec seam", file: "src/templates/npmLauncher.ts", line: 18 },
  {
    message: "process reference is not allowed in src/templates/npmLauncher.ts",
    file: "src/templates/npmLauncher.ts",
    line: 19,
  },
  {
    message: "getBuiltinModule reference is not allowed in src/templates/npmLauncher.ts",
    file: "src/templates/npmLauncher.ts",
    line: 16,
  },
  {
    message: "createRequire reference is not allowed in src/templates/npmLauncher.ts",
    file: "src/templates/npmLauncher.ts",
    line: 15,
  },
];

const SUP002_NPM_LAUNCHER_IMPORT_LINES = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 20, 21];

test("SUP-002 reports AST module/loader/meta bans and forbidden references in child-process-only-in-exec", async (t) => {
  const repo = fixture(t, { "src/templates/npmLauncher.ts": SUP002_NPM_LAUNCHER_REJECT_SOURCE });
  const ast = { "src/templates/npmLauncher.ts": SUP002_NPM_LAUNCHER_REJECT_AST };
  assert.deepEqual(diagnostics(await repo.check("SUP-002", "child-process-only-in-exec", { ast })), [
    ...SUP002_NPM_LAUNCHER_IMPORT_LINES.map((line) => ({
      message: "child_process imported outside src/exec.ts",
      file: "src/templates/npmLauncher.ts",
      line,
    })),
    ...SUP002_NPM_LAUNCHER_EXPECTED_REF_FINDINGS,
  ]);
});

test("SUP-002 keeps Deno, shell, and blanket checks unblanked alongside AST bans in npmLauncher.ts", async (t) => {
  const repo = fixture(t, { "src/templates/npmLauncher.ts": SUP002_NPM_LAUNCHER_REJECT_SOURCE });
  const ast = { "src/templates/npmLauncher.ts": SUP002_NPM_LAUNCHER_REJECT_AST };
  assert.deepEqual(diagnostics(await repo.check("SUP-002", "no-shell-true")), [
    { message: "shell: true is not allowed", file: "src/templates/npmLauncher.ts", line: 3 },
  ]);
  assert.deepEqual(diagnostics(await repo.check("SUP-002", "deno-exec-boundary", { ast })), [
    { message: "Deno.Command outside the exec seam", file: "src/templates/npmLauncher.ts", line: 2 },
    { message: "Deno shell-equivalent spawn is not allowed", file: "src/templates/npmLauncher.ts", line: 2 },
    ...SUP002_NPM_LAUNCHER_IMPORT_LINES.map((line) => ({
      message: "node:child_process is not a Deno spawn API",
      file: "src/templates/npmLauncher.ts",
      line,
    })),
    ...SUP002_NPM_LAUNCHER_EXPECTED_REF_FINDINGS,
    { message: "Deno blanket permission grant is not allowed", file: "src/templates/npmLauncher.ts", line: 4 },
  ]);
});

const SUP002_NPM_LAUNCHER_FAIL_CLOSED_CASES: { content: string; ast: AstFixture; expected: RegExp }[] = [
  {
    content: 'type T = "node:child_process";\nexport const ok = 1;\n',
    ast: { language: "typescript", literals: [] },
    expected: /Cannot reconcile blanked literal with AST/u,
  },
  {
    content: "export const ok = 1;\n",
    ast: { language: "typescript", literals: [{ value: "node:child_process" }] },
    expected: /Cannot reconcile blanked literal with AST/u,
  },
  {
    content: "if (false) { const r = /`/; }\n",
    ast: { language: "typescript", literals: [] },
    expected: /Cannot reconcile AST regex literals/u,
  },
  {
    content: "export const ok = 1;\n",
    ast: {
      language: "typescript",
      literals: [],
      nodes: { ImportExpression: [{ type: "ImportExpression", source: buildBranchOverflow(33) }] },
    },
    expected: /String candidate expansion exceeded limit/u,
  },
  {
    content: "export const ok = 1;\n",
    ast: {
      language: "typescript",
      literals: [],
      nodes: {
        CallExpression: [
          {
            type: "CallExpression",
            callee: { type: "Identifier", name: "require" },
            arguments: [buildBranchOverflow(33)],
          },
        ],
      },
    },
    expected: /String candidate expansion exceeded limit/u,
  },
];

test("SUP-002 fails closed on unmatched bare child_process literals, regex ambiguity, and overflow in npmLauncher.ts", async (t) => {
  for (const { content, ast, expected } of SUP002_NPM_LAUNCHER_FAIL_CLOSED_CASES) {
    const repo = fixture(t, { "src/templates/npmLauncher.ts": content });
    for (const rule of ["child-process-only-in-exec", "deno-exec-boundary"] as const) {
      await assert.rejects(repo.check("SUP-002", rule, { ast: { "src/templates/npmLauncher.ts": ast } }), expected);
    }
  }
});
