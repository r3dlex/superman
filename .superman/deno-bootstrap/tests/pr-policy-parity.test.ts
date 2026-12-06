// Policy-reader suite for `.superman/deno-bootstrap/pr-policy.ts`.
//
// Reads `globToRegExp` and `readJSONC` directly out of the shipped operational
// Deno module and verifies every declared glob and policy-file edge case:
// empty block comments, trailing line comments without a trailing newline,
// trailing escapes, unterminated comments, comment markers inside strings,
// multi-line block comments, and non-object JSON values.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const repository = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const twinPolicy = join(repository, ".superman/deno-bootstrap/pr-policy.ts");

/**
 * The declaration of `name`, read out of a module's own source.
 *
 * A declaration is a top-level function, so its closing brace is the first
 * one in the column zero, and everything between is the declaration itself.
 */
function declaration(path: string, name: string): string {
  const source = readFileSync(path, "utf8");
  const start = source.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`the ${name} declaration was not found in ${path}`);
  const end = source.indexOf("\n}\n", start);
  if (end < 0) throw new Error(`the ${name} declaration in ${path} has no closing brace`);
  return source.slice(start, end + 3);
}

/**
 * The result of running one declaration over a corpus.
 *
 * The declaration is written into a module of its own and imported, so the
 * corpus exercises the shipped source rather than a transcription of it:
 * both runtimes read the types away. The module is named after the policy
 * it came from, because a module is imported once per URL.
 */
async function overCorpus(
  path: string,
  name: string,
  label: string,
  corpus: unknown,
  driver: string,
): Promise<unknown> {
  const root = mkdtempSync(join(tmpdir(), "superman-deno-parity-"));
  try {
    const probe = join(root, `probe-${label}.ts`);
    writeFileSync(probe, `${declaration(path, name)}\n${driver}\n`);
    const module = (await import(pathToFileURL(probe).href)) as {
      results: (corpus: string) => string;
    };
    return JSON.parse(module.results(JSON.stringify(corpus)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The driver that reports what a glob matches. */
const GLOB_DRIVER = `export function results(corpus: string): string {
  const { globs, files } = JSON.parse(corpus) as { globs: string[]; files: string[] };
  return JSON.stringify(globs.map((glob) => {
    const pattern = globToRegExp(glob);
    return { glob, pattern: pattern.source, flags: pattern.flags, matches: files.filter((file) => pattern.test(file)) };
  }));
}`;

/** The driver that reports what a policy file reads as. */
const JSONC_DRIVER = `export function results(corpus: string): string {
  const { texts } = JSON.parse(corpus) as { texts: string[] };
  return JSON.stringify(texts.map((text) => {
    try {
      return { ok: true, value: readJSONC(text) };
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) };
    }
  }));
}`;

/** Every glob the policy declares, in the order it declares them. */
const GLOBS = [
  ".agents/plugins/**",
  ".archgate/**",
  ".claude-plugin/**",
  ".codex-plugin/**",
  ".config/lefthook/**",
  ".github/hooks/**",
  ".github/workflows/**",
  ".superman/**",
  ".superman/vault/candidates/**.md",
  ".superman/vault/raw/**",
  "**/.gitignore",
  "**/.jscpd.json",
  "**/.pnpmfile.*",
  "**/deno.json",
  "**/deno.jsonc",
  "**/deno.lock",
  "**/import_map.json",
  "**/knip.json",
  "**/stryker.config.*",
  "**/tsconfig*.json",
  "**/vitest.config.*",
  "docs/adr/**",
  "docs/agents/**",
  "skills/**",
  "wiki/**.md",
];

/** The paths the globs are asked about. */
const FILES = [
  ".agents/plugins/one/two.md",
  ".github/workflows/ci.yml",
  ".superman/deno-bootstrap/raw-gates.ts",
  ".superman/vault/candidates/one.md",
  ".superman/vault/raw/one.json",
  "docs/adr/0005-github-app-agent-identity.md",
  "docs/agents/domain.md",
  "node_modules/pnpm/bin/pnpm.mjs",
  "skills/one/SKILL.md",
  "src/value.ts",
  "wiki/notes.md",
  "tsconfig.base.json",
  "vitest.config.ts",
];

/** The policy files the reader is asked about, and the shapes it must survive. */
const TEXTS = [
  // The shape the policy reads: an extends and a references list.
  '{ "extends": "./base.json", "references": [{ "path": "./tsconfig.base.json" }] }',
  // A line comment and a trailing comma.
  '{ "a": 1, // the first\n  "b": [1, 2,], }',
  // An empty block comment between a key and its value.
  '{ "a": /**/ 1 }',
  // A trailing line comment with no newline after it.
  '{ "a": 1 } // the last',
  // A trailing escape at the end of the text.
  '{ "a": "a backslash \\',
  // An unterminated block comment.
  '{ "a": 1 /* never closed',
  // Comment markers inside a string.
  '{ "a": "// not a comment", "b": "/* also not */" }',
  // A block comment that spans lines.
  '{ /*\n  the first\n  the second\n  */ "a": 1 }',
  // An empty object.
  "{}",
  // A policy file that is not an object.
  "[1, 2]",
];

test("the Deno pr-policy glob reader matches every declared glob accurately", async () => {
  const corpus = { globs: GLOBS, files: FILES };
  const results = (await overCorpus(twinPolicy, "globToRegExp", "deno", corpus, GLOB_DRIVER)) as {
    glob: string;
    flags: string;
    matches: string[];
  }[];

  assert.equal(results.length, GLOBS.length);
  for (const entry of results) assert.equal(entry.flags, "");
  const matched = Object.fromEntries(results.map((entry) => [entry.glob, entry.matches]));
  assert.deepEqual(matched, {
    ".agents/plugins/**": [".agents/plugins/one/two.md"],
    ".archgate/**": [],
    ".claude-plugin/**": [],
    ".codex-plugin/**": [],
    ".config/lefthook/**": [],
    ".github/hooks/**": [],
    ".github/workflows/**": [".github/workflows/ci.yml"],
    ".superman/**": [
      ".superman/deno-bootstrap/raw-gates.ts",
      ".superman/vault/candidates/one.md",
      ".superman/vault/raw/one.json",
    ],
    ".superman/vault/candidates/**.md": [".superman/vault/candidates/one.md"],
    ".superman/vault/raw/**": [".superman/vault/raw/one.json"],
    "**/.gitignore": [],
    "**/.jscpd.json": [],
    "**/.pnpmfile.*": [],
    "**/deno.json": [],
    "**/deno.jsonc": [],
    "**/deno.lock": [],
    "**/import_map.json": [],
    "**/knip.json": [],
    "**/stryker.config.*": [],
    "**/tsconfig*.json": ["tsconfig.base.json"],
    "**/vitest.config.*": ["vitest.config.ts"],
    "docs/adr/**": ["docs/adr/0005-github-app-agent-identity.md"],
    "docs/agents/**": ["docs/agents/domain.md"],
    "skills/**": ["skills/one/SKILL.md"],
    "wiki/**.md": ["wiki/notes.md"],
  });
});

test("the Deno pr-policy JSONC reader parses every supported policy shape and refuses malformed input", async () => {
  const corpus = { texts: TEXTS };
  const results = (await overCorpus(twinPolicy, "readJSONC", "deno", corpus, JSONC_DRIVER)) as {
    ok: boolean;
    value?: unknown;
    message?: string;
  }[];

  assert.equal(results.length, TEXTS.length);
  assert.deepEqual(results[0], {
    ok: true,
    value: { extends: "./base.json", references: [{ path: "./tsconfig.base.json" }] },
  });
  assert.deepEqual(results[1], { ok: true, value: { a: 1, b: [1, 2] } });
  assert.deepEqual(results[2], { ok: true, value: { a: 1 } });
  assert.deepEqual(results[3], { ok: true, value: { a: 1 } });
  assert.equal(results[4].ok, false);
  assert.equal(results[5].ok, false);
  assert.equal(results[5].message, "Unterminated policy comment");
  assert.deepEqual(results[6], { ok: true, value: { a: "// not a comment", b: "/* also not */" } });
  assert.deepEqual(results[7], { ok: true, value: { a: 1 } });
  assert.deepEqual(results[8], { ok: true, value: {} });
  assert.equal(results[9].ok, false);
  assert.equal(results[9].message, "Expected a policy object");
});
