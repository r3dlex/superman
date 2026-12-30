import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { preCommit } from "../src/gates/preCommit.ts";
import { isAllowlistedBundlePath } from "../src/release/assemble.ts";
import { loadReleasePolicy } from "../src/release/manifest.ts";
import { isAllowlistedReleasePath } from "../src/release-tree.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const REPO_ROOT = join(import.meta.dirname, "..");
const BIOME_BIN = join(REPO_ROOT, "node_modules", ".bin", "biome");
const PLUGIN_REL_PATH = "src/biome/no-comments.ts";
const PLUGIN_PATH = join(REPO_ROOT, PLUGIN_REL_PATH);
const DOLLAR_BRACE = "${";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type BiomePosition = {
  line: number;
  column: number;
};

type BiomeDiagnostic = {
  severity: string;
  message: string;
  category: string;
  location: {
    path: string;
    start: BiomePosition;
    end: BiomePosition;
  };
};

type BiomeJsonReport = {
  summary: {
    errors: number;
    warnings: number;
    infos: number;
    diagnosticsNotPrinted: number;
  };
  diagnostics: BiomeDiagnostic[];
};

type ExpectedSpan = {
  path: string;
  start: BiomePosition;
  end: BiomePosition;
};

function createFixture(
  files: Record<string, string>,
  options: { plugins?: readonly string[]; gitRepo?: boolean } = {},
): string {
  const dir = options.gitRepo
    ? initRepo("superman-biome-plugin-")
    : mkdtempSync(join(tmpdir(), "superman-biome-plugin-"));
  tempDirs.push(dir);
  const config = {
    $schema: "https://biomejs.dev/schemas/2.6.11/schema.json",
    ...(options.gitRepo ? { vcs: { enabled: true, clientKind: "git", useIgnoreFile: true } } : {}),
    formatter: { indentStyle: "space", indentWidth: 2, lineWidth: 120 },
    linter: { enabled: true, rules: { preset: "recommended" } },
    javascript: { formatter: { quoteStyle: "double", semicolons: "always" } },
    plugins: options.plugins ?? [PLUGIN_PATH],
  };
  writeFileSync(join(dir, "biome.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return dir;
}

function createPreCommitFixture(): string {
  const cwd = createFixture(
    {
      "package.json": '{\n  "name": "fixture",\n  "packageManager": "pnpm@12.29.0"\n}\n',
      "lefthook.yml": "min_version: 2.2.2\n",
      "tools/fake.mjs": "#!/usr/bin/env node\nprocess.exit(0);\n",
      "src/base.ts": "export const base = 1;\n",
    },
    { gitRepo: true },
  );
  mkdirSync(join(cwd, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(cwd, "node_modules", ".bin", "archgate"), `#!${process.execPath}\nprocess.exit(0);\n`, {
    mode: 0o755,
  });
  const config = {
    $schema: "file:///release/schema/config.v1.json",
    version: 1,
    forge: {
      kind: "github",
      repo: "r3dlex/superman",
      baseBranch: "main",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates (macos-15)", app: "github-actions" }],
    },
    identity: { approvers: ["br4vesirrobin"], agent: { mode: "machine-user", login: "acme-bot" } },
    paths: {
      whyAdrs: "docs/adr",
      glossary: "GLOSSARY.md",
      rules: ".archgate/adrs",
      tests: ["test/**/*.test.ts"],
      testSupport: ["test/**"],
      protected: [".archgate/**", "superman.*.json", "lefthook.yml", ".superman/hooks/**"],
      protectedFields: [{ file: "package.json", pointers: ["/packageManager"] }],
    },
    branches: { spec: "spec/{slug}", ticket: "ticket/{slug}-{nn}" },
    gates: {
      typecheck: [process.execPath, "tools/fake.mjs", "typecheck"],
      lint: [BIOME_BIN, "ci"],
      lintStaged: [BIOME_BIN, "check", "--staged", "--no-errors-on-unmatched"],
      test: [process.execPath, "tools/fake.mjs", "test"],
      testRelated: [process.execPath, "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
      comments: { enabled: false },
    },
  };
  writeFileSync(join(cwd, "superman.config.json"), `${JSON.stringify(config, null, 2)}\n`, "utf8");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "init");
  git(cwd, "checkout", "-qb", "ticket/demo-01");
  return cwd;
}

function runBiome(cwd: string, args: readonly string[]): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync(BIOME_BIN, args, { cwd, encoding: "utf8" });
  expect(result.error).toBeUndefined();
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function runBiomeJson(
  cwd: string,
  targets: readonly string[],
): {
  status: number | null;
  stdout: string;
  stderr: string;
  report: BiomeJsonReport | null;
} {
  const result = runBiome(cwd, ["check", "--reporter=json", "--colors=off", "--max-diagnostics=none", ...targets]);
  let report: BiomeJsonReport | null = null;
  try {
    report = JSON.parse(result.stdout) as BiomeJsonReport;
  } catch {
    report = null;
  }
  return { ...result, report };
}

function sortSpans(spans: readonly ExpectedSpan[]): ExpectedSpan[] {
  return [...spans].sort(
    (left, right) =>
      left.path.localeCompare(right.path) ||
      left.start.line - right.start.line ||
      left.start.column - right.start.column ||
      left.end.line - right.end.line ||
      left.end.column - right.end.column,
  );
}

function assertPluginDiagnostics(
  cwd: string,
  targets: readonly string[],
  expected: readonly ExpectedSpan[],
): BiomeDiagnostic[] {
  const run = runBiomeJson(cwd, targets);
  if (run.status !== 0 || run.report === null) {
    expect.fail(
      `Pinned Biome failed to run plugin cleanly (status ${String(run.status)}): ${run.stdout}\n${run.stderr}`,
    );
  }
  if (run.report.summary.errors !== 0) {
    expect.fail(`Pinned Biome reported ${String(run.report.summary.errors)} errors: ${run.stdout}`);
  }
  if (run.report.summary.diagnosticsNotPrinted !== 0) {
    expect.fail(`Pinned Biome truncated ${String(run.report.summary.diagnosticsNotPrinted)} diagnostics`);
  }
  const pluginDiagnostics = run.report.diagnostics.filter((entry) => entry.category === "plugin");
  if (expected.length > 0 && pluginDiagnostics.length === 0) {
    expect.fail(`Pinned Biome reported no plugin diagnostics for ${targets.join(", ")}`);
  }
  const observedSpans = sortSpans(
    pluginDiagnostics.map((entry) => ({
      path: entry.location.path,
      start: entry.location.start,
      end: entry.location.end,
    })),
  );
  expect(observedSpans).toEqual(sortSpans(expected));
  for (const diagnostic of pluginDiagnostics) {
    expect(diagnostic.severity).toBe("info");
  }
  return pluginDiagnostics;
}

function readLatestPreCommitReceipt(cwd: string): Record<string, unknown> {
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  const name = readdirSync(directory)
    .filter((entry) => entry.startsWith("gate.pre-commit-"))
    .sort()
    .at(-1);
  return JSON.parse(readFileSync(join(directory, name ?? ""), "utf8")) as Record<string, unknown>;
}

test("Biome plugin marks single-line, multi-line block, documentation, template-substitution, and EOF comments in a TypeScript file at their exact positions while ignoring a hashbang", () => {
  const source = [
    "#!/usr/bin/env node",
    "// line comment",
    "/* block comment */",
    "/*",
    " * multi-line block",
    " */",
    "/** doc comment */",
    "/**",
    " * multi-line doc",
    " */",
    "export const alpha = 1; // trailing comment",
    `export const beta = \`${DOLLAR_BRACE}/* inner block */ alpha}\`;`,
    "// eof comment",
  ].join("\n");
  const cwd = createFixture({ "src/sample.ts": `${source}\n` });

  assertPluginDiagnostics(
    cwd,
    ["src/sample.ts"],
    [
      { path: "src/sample.ts", start: { line: 2, column: 1 }, end: { line: 2, column: 16 } },
      { path: "src/sample.ts", start: { line: 3, column: 1 }, end: { line: 3, column: 20 } },
      { path: "src/sample.ts", start: { line: 4, column: 1 }, end: { line: 6, column: 4 } },
      { path: "src/sample.ts", start: { line: 7, column: 1 }, end: { line: 7, column: 19 } },
      { path: "src/sample.ts", start: { line: 8, column: 1 }, end: { line: 10, column: 4 } },
      { path: "src/sample.ts", start: { line: 11, column: 25 }, end: { line: 11, column: 44 } },
      { path: "src/sample.ts", start: { line: 12, column: 24 }, end: { line: 12, column: 41 } },
      { path: "src/sample.ts", start: { line: 13, column: 1 }, end: { line: 13, column: 15 } },
    ],
  );
});

test("Biome plugin marks line, block, documentation, and single- or multi-line JSX comments in TSX and JSX files at their exact positions", () => {
  const tsxSource = [
    "// jsx line comment",
    "/* jsx block comment */",
    "/** jsx doc comment */",
    "export function Banner() {",
    "  return (",
    "    <div>",
    "      {/* child comment */}",
    "      {/* multi-line",
    "       * jsx comment */}",
    "      hello",
    "    </div>",
    "  );",
    "}",
  ].join("\n");
  const jsxSource = [
    "// plain jsx line",
    "export function Card() {",
    "  return <article>{/* card note */}ok</article>;",
    "}",
  ].join("\n");
  const cwd = createFixture({
    "src/banner.tsx": `${tsxSource}\n`,
    "src/card.jsx": `${jsxSource}\n`,
  });

  assertPluginDiagnostics(
    cwd,
    ["src/banner.tsx", "src/card.jsx"],
    [
      { path: "src/banner.tsx", start: { line: 1, column: 1 }, end: { line: 1, column: 20 } },
      { path: "src/banner.tsx", start: { line: 2, column: 1 }, end: { line: 2, column: 24 } },
      { path: "src/banner.tsx", start: { line: 3, column: 1 }, end: { line: 3, column: 23 } },
      { path: "src/banner.tsx", start: { line: 7, column: 8 }, end: { line: 7, column: 27 } },
      { path: "src/banner.tsx", start: { line: 8, column: 8 }, end: { line: 9, column: 24 } },
      { path: "src/card.jsx", start: { line: 1, column: 1 }, end: { line: 1, column: 18 } },
      { path: "src/card.jsx", start: { line: 3, column: 20 }, end: { line: 3, column: 35 } },
    ],
  );
});

test("Biome plugin marks line, block, and documentation comments in a TypeScript declaration file at their exact positions", () => {
  const source = [
    "// declaration line",
    "/* declaration block */",
    "/** declaration doc */",
    "export declare const limit: number;",
  ].join("\n");
  const cwd = createFixture({ "src/types.d.ts": `${source}\n` });

  assertPluginDiagnostics(
    cwd,
    ["src/types.d.ts"],
    [
      { path: "src/types.d.ts", start: { line: 1, column: 1 }, end: { line: 1, column: 20 } },
      { path: "src/types.d.ts", start: { line: 2, column: 1 }, end: { line: 2, column: 24 } },
      { path: "src/types.d.ts", start: { line: 3, column: 1 }, end: { line: 3, column: 23 } },
    ],
  );
});

test("Biome plugin marks comments in JavaScript module and CommonJS script files at their exact positions", () => {
  const jsSource = ["// js module comment", "/* js block */", "export const jsValue = 1;"].join("\n");
  const cjsSource = ["// script comment", "module.exports = { ok: true };"].join("\n");
  const cwd = createFixture({
    "src/module.js": `${jsSource}\n`,
    "src/script.cjs": `${cjsSource}\n`,
  });

  assertPluginDiagnostics(
    cwd,
    ["src/module.js", "src/script.cjs"],
    [
      { path: "src/module.js", start: { line: 1, column: 1 }, end: { line: 1, column: 21 } },
      { path: "src/module.js", start: { line: 2, column: 1 }, end: { line: 2, column: 15 } },
      { path: "src/script.cjs", start: { line: 1, column: 1 }, end: { line: 1, column: 18 } },
    ],
  );
});

test("Biome plugin marks tool directives and non-plugin Biome suppressions because it carries no directive list", () => {
  const source = [
    '/// <reference path="./types.d.ts" />',
    "// @ts-expect-error deliberate type mismatch in fixture",
    "export const expected = 1;",
    "// biome-ignore lint/suspicious/noExplicitAny: fixture directive",
    "export const value: any = expected;",
  ].join("\n");
  const cwd = createFixture({ "src/directive.ts": `${source}\n` });

  assertPluginDiagnostics(
    cwd,
    ["src/directive.ts"],
    [
      { path: "src/directive.ts", start: { line: 1, column: 1 }, end: { line: 1, column: 38 } },
      { path: "src/directive.ts", start: { line: 2, column: 1 }, end: { line: 2, column: 56 } },
      { path: "src/directive.ts", start: { line: 4, column: 1 }, end: { line: 4, column: 65 } },
    ],
  );
});

test("Biome plugin marks nothing in comment-free TypeScript, JSX, and declaration files", () => {
  const cwd = createFixture({
    "src/clean.ts": "export const clean = 1;\n",
    "src/clean.tsx": "export function Clean() {\n  return <section>ok</section>;\n}\n",
    "src/clean.d.ts": "export declare const clean: number;\n",
  });

  assertPluginDiagnostics(cwd, ["src/clean.ts", "src/clean.tsx", "src/clean.d.ts"], []);
});

test("Biome plugin ignores comment-shaped sequences inside string literals, template literals, regular-expression literals, and JSX text", () => {
  const tsSource = [
    'export const doubleQuoted = "https://example.com // not a comment /* nope */";',
    "export const singleQuoted = 'quote \" // not a comment';",
    `export const templateText = \`url https://example.com // ${DOLLAR_BRACE}doubleQuoted} /* nope */\`;`,
    "export const regexLiteral = /https?:\\/\\/example\\.com\\/\\*test\\*\\//u;",
    "export const regexCharClass = /[//][/*]/u;",
  ].join("\n");
  const tsxSource = ["export function LinkText() {", "  return <span>https://example.com</span>;", "}"].join("\n");
  const cwd = createFixture({
    "src/decoys.ts": `${tsSource}\n`,
    "src/decoys.tsx": `${tsxSource}\n`,
  });

  assertPluginDiagnostics(cwd, ["src/decoys.ts", "src/decoys.tsx"], []);
});

test("Biome plugin names every comment-policy destination in each diagnostic message", () => {
  const cwd = createFixture({
    "src/sample.ts": "// explain why\nexport const count = 1;\n",
  });

  const diagnostics = assertPluginDiagnostics(
    cwd,
    ["src/sample.ts"],
    [{ path: "src/sample.ts", start: { line: 1, column: 1 }, end: { line: 1, column: 15 } }],
  );

  const message = diagnostics[0]?.message ?? "";
  expect(message).toContain("no-comments");
  expect(message).toContain("name or type");
  expect(message).toContain("behavior test");
  expect(message).toContain("GLOSSARY.md");
  expect(message).toContain("why ADR");
  expect(message).toContain("docs/adr/");
  expect(message).toContain("workaround ADR");
  expect(message).toContain(".archgate/adrs/WRK-*.md");
});

test("Biome plugin leaves biome check exiting 0 and superman gate pre-commit passing G10 on a marked file", async () => {
  const cwd = createPreCommitFixture();
  writeFileSync(join(cwd, "src", "marked.ts"), "// marked in editor\nexport const marked = 2;\n", "utf8");
  git(cwd, "add", "--", "src/marked.ts");

  const plainCheck = runBiome(cwd, ["check", "--error-on-warnings", "src/marked.ts"]);
  expect(plainCheck.status, `${plainCheck.stdout}\n${plainCheck.stderr}`).toBe(0);

  assertPluginDiagnostics(
    cwd,
    ["--staged", "--no-errors-on-unmatched", "--", "src/marked.ts"],
    [{ path: "src/marked.ts", start: { line: 1, column: 1 }, end: { line: 1, column: 20 } }],
  );

  const gateResult = await preCommit(cwd, { host: nodeHost(), env: { ...process.env, ARCHGATE_BIN: undefined } });
  expect(gateResult.code, gateResult.stderr).toBe(0);
  expect(gateResult.stdout).toContain("gate pre-commit: ok");
  const checks = readLatestPreCommitReceipt(cwd).results as Array<{ gate: string; status: string }>;
  expect(checks.find((entry) => entry.gate === "G10")).toMatchObject({ gate: "G10", status: "pass" });
});

test("Biome plugin lives at a release-tree path admitted by both source and registered platform allowlists and carries no relative imports", () => {
  const policy = loadReleasePolicy(REPO_ROOT);
  const registeredPolicy = structuredClone(policy);
  registeredPolicy.manifest.allowlist.platformArchive.exact.push(PLUGIN_REL_PATH);
  expect(isAllowlistedBundlePath(PLUGIN_REL_PATH, "source", policy, ["ship", "adr-rule"])).toBe(true);
  expect(isAllowlistedBundlePath(PLUGIN_REL_PATH, "platform", registeredPolicy, ["ship", "adr-rule"])).toBe(true);
  expect(isAllowlistedReleasePath(PLUGIN_REL_PATH, ["ship", "adr-rule"])).toBe(true);

  expect(existsSync(PLUGIN_PATH), `Expected plugin file at ${PLUGIN_PATH}`).toBe(true);
  const source = readFileSync(PLUGIN_PATH, "utf8");
  expect(source).not.toMatch(/(?:from|import\s*\()\s*["']\.\.?\//u);
});

test("Biome plugin fixture assertion fails when pinned Biome cannot load the configured plugin file", () => {
  const cwd = createFixture(
    { "src/sample.ts": "// comment\nexport const value = 1;\n" },
    { plugins: ["./missing-plugin.ts"] },
  );

  expect(() =>
    assertPluginDiagnostics(
      cwd,
      ["src/sample.ts"],
      [{ path: "src/sample.ts", start: { line: 1, column: 1 }, end: { line: 1, column: 11 } }],
    ),
  ).toThrow(/Pinned Biome failed to run plugin cleanly/u);
});

test("Biome plugin fixture assertion fails when a configured plugin throws at runtime under pinned Biome", () => {
  const cwd = createFixture(
    {
      "broken-plugin.ts": [
        'const runtime = await import(["@biomejs", "runtime", "plugin"].join("/"));',
        "export const broken = runtime.defineRule({",
        '  query: runtime.ast("JS_MODULE"),',
        "  run() {",
        '    throw new Error("broken plugin rule");',
        "  },",
        "});",
      ].join("\n"),
      "src/sample.ts": "// comment\nexport const value = 1;\n",
    },
    { plugins: ["./broken-plugin.ts"] },
  );

  expect(() =>
    assertPluginDiagnostics(
      cwd,
      ["src/sample.ts"],
      [{ path: "src/sample.ts", start: { line: 1, column: 1 }, end: { line: 1, column: 11 } }],
    ),
  ).toThrow(/Pinned Biome failed to run plugin cleanly/u);
});

test("Biome plugin fixture assertion fails when pinned Biome reports none of a commented fixture's comments", () => {
  const cwd = createFixture({ "src/sample.ts": "// comment\nexport const value = 1;\n" }, { plugins: [] });

  expect(() =>
    assertPluginDiagnostics(
      cwd,
      ["src/sample.ts"],
      [{ path: "src/sample.ts", start: { line: 1, column: 1 }, end: { line: 1, column: 11 } }],
    ),
  ).toThrow(/Pinned Biome reported no plugin diagnostics/u);
});
