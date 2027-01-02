import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { run } from "../src/cli.ts";
import { type CommentDirective, filterProseComments } from "../src/gates/commentDirectives.ts";
import { scanTsJsComments } from "../src/gates/commentTsScanner.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const BUILTIN_SOURCES = {
  typescript: { kind: "builtin" },
  javascript: { kind: "builtin" },
  yaml: { kind: "builtin" },
  json: { kind: "builtin" },
};

const tempDirs: string[] = [];
const FIXED_NOW = () => new Date("2026-12-13T10:00:00.000Z");
const STRICT_TRIPLE_SLASH_PATTERN =
  "^///\\s*<reference(?:\\s+(?:path|types|lib|no-default-lib|resolution-mode)\\s*=\\s*(?:\"[^\"\\r\\n]*\"|'[^'\\r\\n]*'))+\\s*/>\\s*$";
const DEFAULT_DIRECTIVES = [
  {
    language: "typescript",
    pattern: STRICT_TRIPLE_SLASH_PATTERN,
    position: "top",
    allowTrailingText: false,
    reason: "Archgate rule file type reference",
  },
];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function writeFiles(root: string, files: Record<string, string>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
}

function defaultBaseline(overrides?: Record<string, unknown>): string {
  return `${JSON.stringify({ version: 1, exclude: ["pnpm-lock.yaml"], directives: [], counts: {}, ...overrides }, null, 2)}\n`;
}

function installPassTools(binDir: string): void {
  const vitestPass = JSON.stringify({
    success: true,
    numTotalTests: 1,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
  });
  const archgatePass = JSON.stringify({
    passed: true,
    summary: { totalRules: 1, passedRules: 1, failedRules: 0, errors: 0, warnings: 0, info: 0 },
    results: [{ ruleId: "GEN-001", passed: true, violations: [] }],
  });
  const biomePass = JSON.stringify({ diagnostics: [] });
  const scripts: Record<string, string> = {
    archgate: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.61.0; exit 0; fi\nprintf '%s\\n' '${archgatePass}'\n`,
    tsrs: "#!/bin/sh\nexit 0\n",
    biome: `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "Version: 2.6.4"; exit 0; fi\nprintf '%s\\n' '${biomePass}'\n`,
    vitest: `#!/bin/sh\nprintf '%s\\n' '${vitestPass}'\n`,
  };
  mkdirSync(binDir, { recursive: true });
  for (const [name, content] of Object.entries(scripts)) {
    const file = join(binDir, name);
    writeFileSync(file, content, "utf8");
    chmodSync(file, 0o755);
  }
}

function makeCommentRepo(options?: { baseline?: string; files?: Record<string, string>; withTools?: boolean }): {
  cwd: string;
  baseSha: string;
  env: Record<string, string | undefined>;
} {
  const cwd = mkdtempSync(join(tmpdir(), "superman-g13-tsjs-"));
  const binDir = mkdtempSync(join(tmpdir(), "superman-g13-tsjs-bin-"));
  tempDirs.push(cwd, binDir);
  if (options?.withTools) installPassTools(binDir);
  gitIn(cwd, "init", "-b", "main");
  const config = JSON.parse(
    configTemplate({
      repoKind: "ts",
      repo: "r3dlex/demo",
      approver: "alice",
      appId: 12345,
      appSlug: "demo-bot",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "ci", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  const gates = config.gates as Record<string, unknown>;
  gates.typecheck = ["tsrs", "--noEmit"];
  gates.lint = ["biome", "ci"];
  gates.lintStaged = ["biome", "check"];
  gates.test = ["vitest", "run"];
  gates.testRelated = ["vitest", "related", "--run"];
  gates.knip = { enabled: false };
  gates.jscpd = { enabled: false };
  gates.comments = { enabled: true, sources: BUILTIN_SOURCES };
  writeFiles(cwd, {
    "superman.config.json": `${JSON.stringify(config, null, 2)}\n`,
    ".gitignore": "node_modules/\n.superman-ci/\n",
    ".scratch/demo/spec.md": "# Demo\n",
    ".scratch/demo/issues/01-feature.md":
      "# 01: Feature\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    ".superman/comment-baselines.json": options?.baseline ?? defaultBaseline(),
    ...(options?.files ?? {}),
  });
  gitIn(cwd, "add", "-A");
  gitIn(cwd, "commit", "-m", "base");
  const baseSha = gitIn(cwd, "rev-parse", "HEAD");
  gitIn(cwd, "update-ref", "refs/remotes/origin/main", baseSha);
  gitIn(cwd, "checkout", "-b", "ticket/demo-01");
  const env = cleanAffectedEnv(options?.withTools ? { PATH: `${binDir}:${process.env.PATH ?? ""}` } : {});
  return { cwd, baseSha, env };
}

type ReceiptEntry = {
  gate: string;
  status: string;
  kind?: string;
  reason?: string;
  metrics?: Record<string, unknown>;
  evidence?: Record<string, unknown>;
};

type ParsedReceipt = {
  verdict: string;
  results: ReceiptEntry[];
};

async function runG13PrePr(repo: {
  cwd: string;
  baseSha: string;
  env: Record<string, string | undefined>;
}): Promise<{ code: number; stdout: string; stderr: string; receipt: ParsedReceipt }> {
  const receiptPath = ".superman-ci/g13-receipt.json";
  const outcome = await run(["gate", "pre-pr", "--base", repo.baseSha, "--receipt", receiptPath, "--gate", "G13"], {
    cwd: repo.cwd,
    host: nodeHost(),
    env: repo.env,
  });
  const fullReceiptPath = join(repo.cwd, receiptPath);
  const receipt: ParsedReceipt = existsSync(fullReceiptPath)
    ? (JSON.parse(readFileSync(fullReceiptPath, "utf8")) as ParsedReceipt)
    : { verdict: "", results: [] };
  return { code: outcome.code, stdout: outcome.stdout, stderr: outcome.stderr, receipt };
}

function readLatestPreCommitReceipt(cwd: string): ParsedReceipt {
  const dir = join(cwd, ".git", "superman", "receipts");
  const files = readdirSync(dir)
    .filter((name: string) => name.startsWith("gate.pre-commit-"))
    .sort();
  return JSON.parse(readFileSync(join(dir, files[files.length - 1]), "utf8")) as ParsedReceipt;
}

describe("G13 TypeScript and JavaScript prose-comment scanning through superman gate pre-pr", () => {
  test("gate pre-pr fails G13 when a tracked TypeScript file contains a line prose comment", async () => {
    const repo = makeCommentRepo({
      files: {
        "src/app.ts": "export const value = 1;\n// explains value\n",
      },
    });
    const res = await runG13PrePr(repo);
    expect(res.code).toBe(1);
    expect(res.receipt.verdict).toBe("fail");
    const g13 = res.receipt.results.find((entry: ReceiptEntry) => entry.gate === "G13");
    expect(g13?.status).toBe("fail");
    expect(g13?.kind).toBe("policy-refusal");
    expect(g13?.reason).toContain("src/app.ts:2:");
    expect(g13?.reason).toContain("GLOSSARY.md");
  });

  test("gate pre-pr rejects line, block, JSDoc, template-substitution, JSX, and HTML comments across every TS/JS extension and passes clean pairs", async () => {
    const cases: readonly [string, string, number, string][] = [
      ["src/line.ts", "export const a = 1;\n// line prose\n", 2, "export const a = 1;\n"],
      ["src/block.mts", "/* block prose */\nexport const a = 1;\n", 1, "export const a = 1;\n"],
      [
        "src/doc.cts",
        "/**\n * documentation prose\n */\nconst a: number = 1;\nexport = a;\n",
        1,
        "const a: number = 1;\nexport = a;\n",
      ],
      ["src/types.d.ts", "// ambient prose\nexport declare const a: number;\n", 1, "export declare const a: number;\n"],
      [
        "src/types.d.mts",
        "/* esm declaration prose */\nexport declare const b: string;\n",
        1,
        "export declare const b: string;\n",
      ],
      [
        "src/types.d.cts",
        "/** cjs declaration prose */\nexport declare const c: boolean;\n",
        1,
        "export declare const c: boolean;\n",
      ],
      ["src/tpl.js", "export const s = `ok ${/* inner */ 1}`;\n", 1, "export const s = `ok ${1}`;\n"],
      [
        "src/tpl.mjs",
        "export const s = `outer ${`inner ${// nested line\n 1}`}`;\n",
        1,
        "export const s = `outer ${`inner ${1}`}`;\n",
      ],
      ["src/cjs.cjs", "<!-- html open comment\nmodule.exports = 1;\n", 1, "module.exports = 1;\n"],
      [
        "src/html-close.js",
        "export const a = 1;\n--> html close comment\n",
        2,
        "let x = 2;\nwhile (x-->0) { x -= 1; }\nexport { x };\n",
      ],
      ["src/view.tsx", "export const v = <div>{/* jsx comment */}ok</div>;\n", 1, "export const v = <div>ok</div>;\n"],
      [
        "src/view.jsx",
        "export const v = <div\n  /* tag comment */\n>ok</div>;\n",
        2,
        "export const v = <div>ok</div>;\n",
      ],
    ];

    const invalidFiles: Record<string, string> = {};
    const validFiles: Record<string, string> = {
      "src/ignored.ts.bak": "// backup ignored\n",
      "src/ignored.js.txt": "// text ignored\n",
      "src/ignoredts": "// missing dot ignored\n",
      "src/ignored.mtsx": "// invalid extension ignored\n",
      "src/ignored.cjsx": "// invalid extension ignored\n",
    };
    for (const [file, invalid, , valid] of cases) {
      invalidFiles[file] = invalid;
      validFiles[file] = valid;
    }

    const badRepo = makeCommentRepo({ files: invalidFiles });
    const badRes = await runG13PrePr(badRepo);
    expect(badRes.code).toBe(1);
    const badG13 = badRes.receipt.results.find((entry: ReceiptEntry) => entry.gate === "G13");
    expect(badG13?.metrics).toMatchObject({ proseComments: cases.length, failures: cases.length });
    for (const [file, , expectedLine] of cases) {
      expect(badG13?.reason).toContain(`${file}:${expectedLine}:`);
    }

    const goodRepo = makeCommentRepo({ files: validFiles });
    const goodRes = await runG13PrePr(goodRepo);
    expect(goodRes.code, goodRes.stderr).toBe(0);
    const goodG13 = goodRes.receipt.results.find((entry: ReceiptEntry) => entry.gate === "G13");
    expect(goodG13).toMatchObject({
      gate: "G13",
      status: "pass",
      metrics: { proseComments: 0, scannedFiles: cases.length + 2 },
    });
  });

  test("gate pre-pr ignores hashbangs and comment-like text inside strings, templates, regexes, and JSX text and catches trailing real comments", async () => {
    const cleanRepo = makeCommentRepo({
      files: {
        "src/inert.ts": [
          "#!/usr/bin/env deno // hashbang is not a comment",
          'export const a = "// not a comment /* neither */";',
          "export const b = '/* still not */';",
          "export const c = `raw // not a comment /* neither */`;",
          String.raw`export const d = /https?:\/\/|\/\*.*\*\//gu;`,
          "export const e = /[/*]'\"`/g;",
          "",
        ].join("\n"),
        "src/inert.tsx": [
          "export const view = <div>don't panic // not a comment /* neither */</div>;",
          'export const frag = <>https://example.com /* inert */<span title="/* inert */">{"// inert"}</span></>;',
          "export const generic = <T extends string>(x: T) => x;",
          "export const genericComma = <T,>(x: T) => x;",
          "",
        ].join("\n"),
        "src/inert.jsx": "export const el = <section>https://example.com // inert /* inert */</section>;\n",
      },
    });
    const cleanRes = await runG13PrePr(cleanRepo);
    expect(cleanRes.code, cleanRes.stderr).toBe(0);
    expect(cleanRes.receipt.results[0]).toMatchObject({ gate: "G13", status: "pass", metrics: { proseComments: 0 } });

    const dirtyRepo = makeCommentRepo({
      files: {
        "src/after-inert.tsx": [
          "#!/usr/bin/env deno",
          "export const view = <div>don't panic // inert</div>;",
          "// real prose comment after JSX",
          "",
        ].join("\n"),
      },
    });
    const dirtyRes = await runG13PrePr(dirtyRepo);
    expect(dirtyRes.code).toBe(1);
    expect(dirtyRes.receipt.results[0]?.reason).toContain("src/after-inert.tsx:3:");
    expect(dirtyRes.receipt.results[0]?.metrics).toMatchObject({ proseComments: 1 });
  });

  test("gate pre-pr enforces tool directive position, language, allowTrailingText, and runtime inline-suppression refusal", async () => {
    const validTopRepo = makeCommentRepo({
      baseline: defaultBaseline({ directives: DEFAULT_DIRECTIVES }),
      files: {
        "src/top.ts": [
          "#!/usr/bin/env deno",
          '/// <reference path="../rules.d.ts" />',
          "/// <reference types='node' />",
          '/// <reference lib="es2022" no-default-lib="true" />',
          '/// <reference types="pkg" resolution-mode="import" />',
          "export const x = 1;",
          "",
        ].join("\n"),
      },
    });
    const validTopRes = await runG13PrePr(validTopRepo);
    expect(validTopRes.code, validTopRes.stderr).toBe(0);
    expect(validTopRes.receipt.results[0]?.metrics).toMatchObject({ proseComments: 0 });

    const invalidPlacementRepo = makeCommentRepo({
      baseline: defaultBaseline({ directives: DEFAULT_DIRECTIVES }),
      files: {
        "src/middle.ts": 'export const x = 1;\n/// <reference path="../rules.d.ts" />\n',
        "src/after-prose.ts": '// first prose\n/// <reference path="../rules.d.ts" />\nexport const x = 1;\n',
        "src/trailing.ts": '/// <reference path="../rules.d.ts" /> trailing prose\nexport const x = 1;\n',
        "src/wrong-lang.js": '/// <reference path="../rules.d.ts" />\nexport const x = 1;\n',
      },
    });
    const invalidPlacementRes = await runG13PrePr(invalidPlacementRepo);
    expect(invalidPlacementRes.code).toBe(1);
    const placementReason = invalidPlacementRes.receipt.results[0]?.reason ?? "";
    expect(placementReason).toContain("src/middle.ts:2:");
    expect(placementReason).toContain("src/after-prose.ts:1:");
    expect(placementReason).toContain("src/after-prose.ts:2:");
    expect(placementReason).toContain("src/trailing.ts:1:");
    expect(placementReason).toContain("src/wrong-lang.js:1:");
    expect(invalidPlacementRes.receipt.results[0]?.metrics).toMatchObject({ proseComments: 5 });

    const unlistedDirectiveRepo = makeCommentRepo({
      baseline: defaultBaseline({ directives: [] }),
      files: {
        "src/top.ts": '/// <reference path="../rules.d.ts" />\nexport const x = 1;\n',
      },
    });
    const unlistedRes = await runG13PrePr(unlistedDirectiveRepo);
    expect(unlistedRes.code).toBe(1);
    expect(unlistedRes.receipt.results[0]?.reason).toContain("src/top.ts:1:");

    const trailingDirectives = [
      ...DEFAULT_DIRECTIVES,
      {
        language: "typescript",
        pattern: "^//\\s*SAFETY:",
        position: "any",
        allowTrailingText: true,
        reason: "Fixture safety comment allowing free text",
      },
      {
        language: "typescript",
        pattern: "^/\\*\\s*SAFETY:",
        position: "any",
        allowTrailingText: true,
        reason: "Fixture block safety comment allowing free text",
      },
      {
        language: "yaml",
        pattern: "^#\\s*NOTE:",
        position: "any",
        allowTrailingText: true,
        reason: "Fixture YAML note directive",
      },
    ];

    const trailingOkRepo = makeCommentRepo({
      baseline: defaultBaseline({ directives: trailingDirectives }),
      files: {
        "src/safe.ts": "export const x = 1;\n// SAFETY: pointer aligned\n",
        "config/note.yaml": "ok: true\n# NOTE: schema marker\n",
      },
    });
    const trailingOkRes = await runG13PrePr(trailingOkRepo);
    expect(trailingOkRes.code, trailingOkRes.stderr).toBe(0);

    const smuggledSuppressionRepo = makeCommentRepo({
      baseline: defaultBaseline({ directives: trailingDirectives }),
      files: {
        "src/trivy.ts": "export const x = 1;\n// SAFETY: trivy:ignore:AVD-AWS-0086\n",
        "src/multiline.ts": "export const x = 1;\n/* SAFETY: ok\n * biome-ignore lint: reason\n */\n",
        "config/note.yaml": "ok: true\n# NOTE: trivy:ignore:AVD-KSV-0014\n",
      },
    });
    const smuggledRes = await runG13PrePr(smuggledSuppressionRepo);
    expect(smuggledRes.code).toBe(1);
    const smuggledReason = smuggledRes.receipt.results[0]?.reason ?? "";
    expect(smuggledReason).toContain("src/trivy.ts:2:");
    expect(smuggledReason).toContain("src/multiline.ts:2:");
    expect(smuggledReason).toContain("config/note.yaml:2:");
    expect(smuggledRes.receipt.results[0]?.metrics).toMatchObject({ proseComments: 3 });
  });

  test("gate pre-pr refuses inline suppressions in directives and always counts inline suppressions as prose comments", async () => {
    const suppressionDirectives = [
      "^//\\s*biome-ignore\\b",
      "^//\\s*archgate-ignore\\b",
      "^//\\s*@ts-ignore\\b",
      "^//\\s*@ts-expect-error\\b",
      "^//\\s*@ts-nocheck\\b",
      "^//\\s*eslint-disable\\b",
      "^//\\s*deno-lint-ignore\\b",
    ];
    for (const pattern of suppressionDirectives) {
      const repo = makeCommentRepo({
        baseline: defaultBaseline({
          directives: [
            {
              language: "typescript",
              pattern,
              position: "any",
              allowTrailingText: true,
              reason: "Attempted suppression directive",
            },
          ],
        }),
        files: { "src/clean.ts": "export const x = 1;\n" },
      });
      const res = await runG13PrePr(repo);
      expect(res.code, pattern).toBe(1);
      expect(res.receipt.results[0]?.reason, pattern).toMatch(/suppression/iu);
    }

    const suppressionSourceRepo = makeCommentRepo({
      baseline: defaultBaseline({ directives: DEFAULT_DIRECTIVES }),
      files: {
        "src/suppressions.ts": [
          "// biome-ignore lint/suspicious/noDebugger: waiver",
          "// archgate-ignore SUP-001/no-runtime-deps waiver",
          "// @ts-ignore waiver",
          "// @ts-expect-error waiver",
          "// @ts-nocheck",
          "// eslint-disable-next-line no-console",
          "// deno-lint-ignore no-explicit-any",
          "export const x = 1;",
          "",
        ].join("\n"),
      },
    });
    const sourceRes = await runG13PrePr(suppressionSourceRepo);
    expect(sourceRes.code).toBe(1);
    expect(sourceRes.receipt.results[0]?.metrics).toMatchObject({ proseComments: 7, failures: 7 });
  });

  test("gate pre-pr fails closed and names the file on unterminated comment, string, template, regex, or JSX constructs", async () => {
    const repo = makeCommentRepo({
      files: {
        "src/bad-block.ts": "export const a = 1;\n/* unterminated block\n",
        "src/bad-string.ts": 'export const b = "unterminated string\n',
        "src/bad-template.js": "export const c = `unterminated template\n",
        "src/bad-template-expr.mjs": "export const d = `expr ${1 + 2`;\n",
        "src/bad-regex.ts": "export const e = /unterminated\n",
        "src/bad-jsx.tsx": "export const f = <div>// hidden inside unclosed jsx\n",
        "src/bad-jsx-mismatch.jsx": "export const g = <div>ok</span>;\n",
      },
    });
    const res = await runG13PrePr(repo);
    expect(res.code).toBe(1);
    const g13 = res.receipt.results.find((entry: ReceiptEntry) => entry.gate === "G13");
    const reason = g13?.reason ?? "";
    expect(g13?.status).toBe("fail");
    expect(g13?.metrics).toMatchObject({ failures: 7 });
    for (const file of [
      "src/bad-block.ts",
      "src/bad-string.ts",
      "src/bad-template.js",
      "src/bad-template-expr.mjs",
      "src/bad-regex.ts",
      "src/bad-jsx.tsx",
      "src/bad-jsx-mismatch.jsx",
    ]) {
      expect(reason).toContain(file);
      expect(reason).toMatch(/cannot reconcile (?:TYPESCRIPT|JAVASCRIPT) source/u);
    }
  });

  test("gate pre-commit judges staged TypeScript files against staged directives and ignores unstaged edits", async () => {
    const repo = makeCommentRepo({
      withTools: true,
      baseline: defaultBaseline({ directives: DEFAULT_DIRECTIVES }),
      files: { "src/app.ts": "export const x = 1;\n" },
    });
    writeFiles(repo.cwd, {
      "src/app.ts": '/// <reference path="../rules.d.ts" />\nexport const x = 2;\n',
    });
    gitIn(repo.cwd, "add", "src/app.ts");
    writeFiles(repo.cwd, {
      "src/app.ts": '/// <reference path="../rules.d.ts" />\n// unstaged prose comment\nexport const x = 2;\n',
    });

    const passOutcome = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: FIXED_NOW });
    expect(passOutcome.code, passOutcome.stderr).toBe(0);
    const passReceipt = readLatestPreCommitReceipt(repo.cwd);
    expect(passReceipt.results.find((entry: ReceiptEntry) => entry.gate === "G13")).toMatchObject({
      gate: "G13",
      status: "pass",
      metrics: { scannedFiles: 1, proseComments: 0 },
    });

    writeFiles(repo.cwd, { "src/app.ts": "export const x = 2;\n// staged prose comment\n" });
    gitIn(repo.cwd, "add", "src/app.ts");
    writeFiles(repo.cwd, { "src/app.ts": "export const x = 2;\n" });

    const failOutcome = await preCommit(repo.cwd, { host: nodeHost(), env: repo.env, now: FIXED_NOW });
    expect(failOutcome.code).toBe(1);
    expect(failOutcome.stderr).toContain("src/app.ts:2:");
  });

  test("gate pre-pr handles hardened TS/JS/TSX edge cases and refuses same-line suppression smuggling", async () => {
    const cleanRepo = makeCommentRepo({
      baseline: defaultBaseline({
        directives: [
          {
            language: "typescript",
            pattern: "^/\\*\\s*SAFETY:",
            position: "any",
            allowTrailingText: true,
            reason: "Safety invariant",
          },
          {
            language: "yaml",
            pattern: "^#\\s*NOTE:",
            position: "any",
            allowTrailingText: true,
            reason: "Structured note",
          },
        ],
      }),
      files: {
        "src/hardened.ts": [
          "/* SAFETY: checked bounds */",
          "export function check(x: [string, number?], cond: boolean, a: unknown, b: number, c: number, s: string, arr: number[]) {",
          "  const ok = (a as number) < b;",
          "  const y = c > /[/*]/.test(s);",
          "  const z = a as Foo",
          "  if (b < c) {",
          "    if (c > /[/*]/.test(s)) {}",
          "  }",
          "  const o = { a: 1, class: 2 };",
          "  if (cond) { void o; }",
          "  /[/*]/.test(s);",
          "  for (const [item = 1] of /[/*]/) { void item; }",
          "  label: { void arr; }",
          "  /[/*]/.test(s);",
          "  return { ok, y, z };",
          "}",
          "",
        ].join("\n"),
        "src/component.tsx": [
          "export type F = <T>(x: T) => T;",
          "export interface Id { <T>(x: T): T; }",
          "export type P = { fn: <T>(x: T) => void };",
          "export type Ctor = new <T>(x: T) => Box<T>;",
          "export const table = <Table<`a>${string}`> data={1} />;",
          "export const frag = < >// inert</ >;",
          "export const childExpr = <div>\n  {-->0}\n</div>;",
          "export const attrExpr = <div\n  a={-->0}\n/>;",
          "",
        ].join("\n"),
      },
    });
    const cleanRes = await runG13PrePr(cleanRepo);
    expect(cleanRes.code, cleanRes.stderr).toBe(0);

    const smuggledRepo = makeCommentRepo({
      baseline: defaultBaseline({
        directives: [
          {
            language: "typescript",
            pattern: "^/\\*\\s*SAFETY:",
            position: "any",
            allowTrailingText: true,
            reason: "Safety invariant",
          },
          {
            language: "typescript",
            pattern: "^//\\s*SAFETY:",
            position: "any",
            allowTrailingText: true,
            reason: "Line safety invariant",
          },
          {
            language: "yaml",
            pattern: "^#\\s*NOTE:",
            position: "any",
            allowTrailingText: true,
            reason: "Structured note",
          },
        ],
      }),
      files: {
        "src/smuggled.ts": [
          ["/*", "SAFETY:", "c8", "ignore", "start", "*/"].join(" "),
          ["/*", "SAFETY:", "v8", "ignore", "start", "*/"].join(" "),
          "// SAFETY: NOSONAR",
          "///trivy:ignore:AVD-AWS-0086",
          "/**trivy:ignore:AVD-AWS-0086*/",
          "export const x = cond ? { a: 1 } : { b: 2 } / 2; // prose comment",
          "",
        ].join("\n"),
        "config/smuggled.yml": [
          "# NOTE: foo # noqa: F401",
          "# NOTE: pragma: no cover",
          "# NOTE: type: ignore",
          "k: 1",
          "",
        ].join("\n"),
        "src/bad-hash.ts": "export const x = 1;\n#!/usr/bin/env node\n",
      },
    });
    const smuggledRes = await runG13PrePr(smuggledRepo);
    expect(smuggledRes.code).toBe(1);
    const smuggledReason =
      smuggledRes.receipt.results.find((entry: ReceiptEntry) => entry.gate === "G13")?.reason ?? "";
    expect(smuggledReason).toContain("src/smuggled.ts:1:");
    expect(smuggledReason).toContain("src/smuggled.ts:2:");
    expect(smuggledReason).toContain("src/smuggled.ts:3:");
    expect(smuggledReason).toContain("src/smuggled.ts:4:");
    expect(smuggledReason).toContain("src/smuggled.ts:5:");
    expect(smuggledReason).toContain("src/smuggled.ts:6:");
    expect(smuggledReason).toContain("config/smuggled.yml:1:");
    expect(smuggledReason).toContain("config/smuggled.yml:2:");
    expect(smuggledReason).toContain("config/smuggled.yml:3:");
    expect(smuggledReason).toContain("src/bad-hash.ts");
  });

  test("TS/JS scanner stays within .superman/comment-baselines.json ceiling across repository TS/JS files", () => {
    if ("__stryker__" in globalThis || process.env.STRYKER_MUTATOR_RUNNER !== undefined) return;
    const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
    const recorded = JSON.parse(readFileSync(join(repoRoot, ".superman/comment-baselines.json"), "utf8")) as {
      counts: Record<string, number>;
      directives: {
        language: string;
        pattern: string;
        position: "top" | "any";
        allowTrailingText: boolean;
        reason: string;
      }[];
    };
    const directives = recorded.directives.map((entry) => ({ ...entry, regex: new RegExp(entry.pattern, "u") }));
    const tsJsFiles = Object.keys(recorded.counts).filter((file: string) => /(?:\.[jt]sx|\.[cm]?[jt]s)$/iu.test(file));
    const violations: string[] = [];
    for (const file of tsJsFiles) {
      const fullPath = join(repoRoot, file);
      if (!existsSync(fullPath)) continue;
      const content = readFileSync(fullPath, "utf8");
      const isTs = /(?:\.tsx|\.[cm]?ts)$/iu.test(file);
      const jsx = /\.[jt]sx$/iu.test(file);
      const raw = scanTsJsComments(content, { jsx, typescript: isTs });
      const prose = filterProseComments(raw, isTs ? "typescript" : "javascript", directives);
      if (prose.length > recorded.counts[file]) {
        violations.push(`${file}: measured=${prose.length} ceiling=${recorded.counts[file]}`);
      }
    }
    expect(violations).toEqual([]);
  });
});
