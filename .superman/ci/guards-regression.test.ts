import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { pathToFileURL } from "node:url";
import { fixtureEnvironment } from "./raw-fixture.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const ARCHGATE_BIN = process.env.ARCHGATE_BIN;
const ARCHGATE_LAUNCHER = ARCHGATE_BIN ? [] : [join(REPO_ROOT, "node_modules/archgate/shims/npm/archgate.cjs")];
const ENV = { ...fixtureEnvironment(), ARCHGATE_TELEMETRY: "0" };

interface Finding {
  message: string;
  file?: string;
  line?: number;
  fix?: string;
}

interface CallbackContext {
  scopedFiles: string[];
  readFile(file: string): Promise<string>;
  readJSON(file: string): Promise<unknown>;
  readYAML(file: string): Promise<{ frontmatter: Record<string, unknown> | null; content?: unknown }>;
  glob(pattern: string): Promise<string[]>;
  grep(file: string, pattern: RegExp): Promise<{ file: string; line: number; column: number; content: string }[]>;
  report: { violation(finding: Finding): void; info(finding: Finding): void };
}

interface LoadedRuleSet {
  default: {
    rules: Record<string, { description: string; check(ctx: CallbackContext): Promise<void> }>;
  };
}

function createArchgateRepo(t: TestContext, adr: string, slug: string, why: string) {
  const root = mkdtempSync(join(tmpdir(), "superman-guards-regression-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env: ENV,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  write(".archgate/config.json", JSON.stringify({ domains: { superman: "SUP", workaround: "WRK" }, strict: true }));
  mkdirSync(join(root, ".archgate/adrs"), { recursive: true });
  write(`docs/adr/${why}`, "---\nStatus: accepted\n---\n\n# Fixture rationale\n");
  for (const suffix of ["md", "rules.ts"]) {
    const file = `.archgate/adrs/${adr}-${slug}.${suffix}`;
    copyFileSync(join(REPO_ROOT, file), join(root, file));
  }
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Guards Fixture");
  git("config", "user.email", "guards@example.invalid");
  return {
    write,
    git,
    check(args: string[] = []) {
      const command = ARCHGATE_BIN ?? process.execPath;
      const version = spawnSync(command, [...ARCHGATE_LAUNCHER, "--version"], { env: ENV, encoding: "utf8" });
      assert.equal(version.status, 0, version.stderr);
      assert.equal(version.stdout.trim(), "0.63.0");
      const result = spawnSync(
        command,
        [...ARCHGATE_LAUNCHER, "check", "--adr", adr, "--strict", "--output", "json", ...args],
        { cwd: root, env: ENV, encoding: "utf8", timeout: 10_000 },
      );
      assert.ifError(result.error);
      return { status: result.status, stdout: result.stdout, output: `${result.stdout}${result.stderr}` };
    },
  };
}

function createCallbackRepo(t: TestContext, initial: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "superman-guards-callback-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = new Set<string>();
  const write = (file: string, text: string) => {
    files.add(file);
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  for (const [file, text] of Object.entries(initial)) write(file, text);
  return {
    write,
    async check(
      ruleFile: string,
      ruleId: string,
      options: { scopedFiles?: string[]; frontmatter?: Record<string, Record<string, unknown> | null> } = {},
    ): Promise<Finding[]> {
      const url = pathToFileURL(resolve(REPO_ROOT, ".archgate/adrs", ruleFile));
      const loaded = (await import(url.href)) as LoadedRuleSet;
      const definition = loaded.default.rules[ruleId];
      assert.ok(definition, `${ruleFile}/${ruleId} must exist`);
      const violations: Finding[] = [];
      const ctx: CallbackContext = {
        scopedFiles: options.scopedFiles ?? [...files],
        async readFile(file) {
          return readFileSync(join(root, file), "utf8");
        },
        async readJSON(file) {
          return JSON.parse(await ctx.readFile(file));
        },
        async readYAML(file) {
          return { frontmatter: options.frontmatter?.[file] ?? null };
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
        report: {
          violation: (finding) => violations.push(finding),
          info: () => {},
        },
      };
      await definition.check(ctx);
      return violations;
    },
  };
}

function makeSkill(name: string, lines: number): string {
  const header = `---\nname: ${name}\ndescription: Fixture skill.\ndisable-model-invocation: true\n---\n`;
  return header + "Step.\n".repeat(lines - 5);
}

test("SUP-008 does not treat step name metadata alone as superman gate adoption", (t) => {
  const repo = createArchgateRepo(
    t,
    "SUP-008",
    "tests-through-superman",
    "0010-affected-analysis-and-change-aware-ci.md",
  );
  repo.write(
    ".github/workflows/ci.yml",
    [
      "name: ci",
      "jobs:",
      "  test:",
      "    steps:",
      "      - name: Run checks via superman gate ci",
      "        run: vitest run",
      "",
    ].join("\n"),
  );
  const result = repo.check();
  assert.equal(result.status, 0, result.output);
});

test("SUP-008 adopts on executable src/main.ts gate invocations and blocks direct vitest calls", (t) => {
  const repo = createArchgateRepo(
    t,
    "SUP-008",
    "tests-through-superman",
    "0010-affected-analysis-and-change-aware-ci.md",
  );
  repo.write(
    ".github/workflows/ci.yml",
    [
      "name: ci",
      "jobs:",
      "  verify:",
      "    steps:",
      "      - name: Run quality driver",
      "        run: |",
      '          "$SUPERMAN_DENO_BIN" run --allow-run src/main.ts gate ci',
      "      - name: Sneaky direct vitest step",
      "        run: vitest run",
      "",
    ].join("\n"),
  );
  const result = repo.check();
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /run only through `superman gate` \(SUP-008\)/u);
});

test("SUP-008 passes on real ci.yml and fails when if: false, --affected on nightly, or direct vitest is injected", (t) => {
  const realCi = readFileSync(join(REPO_ROOT, ".github/workflows/ci.yml"), "utf8");
  const clean = createArchgateRepo(
    t,
    "SUP-008",
    "tests-through-superman",
    "0010-affected-analysis-and-change-aware-ci.md",
  );
  clean.write(".github/workflows/ci.yml", realCi);
  assert.equal(clean.check().status, 0);

  const disabled = createArchgateRepo(
    t,
    "SUP-008",
    "tests-through-superman",
    "0010-affected-analysis-and-change-aware-ci.md",
  );
  disabled.write(".github/workflows/ci.yml", realCi.replace("name: g6-slow", "name: g6-slow\n    if: false"));
  const disabledResult = disabled.check();
  assert.equal(disabledResult.status, 1, disabledResult.output);
  assert.match(disabledResult.output, /may not disable jobs or steps with `if: false`/u);

  const affectedNightly = createArchgateRepo(
    t,
    "SUP-008",
    "tests-through-superman",
    "0010-affected-analysis-and-change-aware-ci.md",
  );
  affectedNightly.write(
    ".github/workflows/ci.yml",
    realCi.replace("--receipt .superman-ci/bootstrap.json", "--affected --receipt .superman-ci/bootstrap.json"),
  );
  const affectedResult = affectedNightly.check();
  assert.equal(affectedResult.status, 1, affectedResult.output);
  assert.match(affectedResult.output, /`superman gate nightly` must run the full suite, never --affected/u);

  const strippedNamesWithVitest = createArchgateRepo(
    t,
    "SUP-008",
    "tests-through-superman",
    "0010-affected-analysis-and-change-aware-ci.md",
  );
  const renamedCi = realCi
    .replaceAll("superman gate", "quality driver")
    .replace("- run: pnpm install", "- run: vitest run\n      - run: pnpm install");
  strippedNamesWithVitest.write(".github/workflows/ci.yml", renamedCi);
  const vitestResult = strippedNamesWithVitest.check();
  assert.equal(vitestResult.status, 1, vitestResult.output);
  assert.match(vitestResult.output, /run only through `superman gate` \(SUP-008\)/u);
});

test("SUP-008 accepts scheduled src/main.ts ternary nightly alongside --affected CI and ignores non-run metadata", (t) => {
  const repo = createArchgateRepo(
    t,
    "SUP-008",
    "tests-through-superman",
    "0010-affected-analysis-and-change-aware-ci.md",
  );
  repo.write(
    ".github/workflows/ci.yml",
    [
      "name: ci",
      "on:",
      "  pull_request:",
      "  schedule:",
      "    - cron: '17 2 * * *'",
      "jobs:",
      "  run:",
      "    steps:",
      "      - name: Run vitest checks inside gate",
      "        run: src/main.ts gate ci --affected",
      "      - name: Nightly full check",
      "        run: |",
      `          deno run src/main.ts gate \${{ github.event_name == 'schedule' && 'nightly' || 'ci' }}`,
      "",
    ].join("\n"),
  );
  const result = repo.check();
  assert.equal(result.status, 0, result.output);
});

test("SUP-008 catches quoted run keys, flow step mappings, and URL/colon plain continuations", (t) => {
  for (const [label, stepLines] of [
    ["double-quoted run key", ['      - "run": vitest run']],
    ["single-quoted run key", ["      - 'run': stryker run"]],
    ["flow-style step mapping", ["      - { name: bypass, run: vitest run }"]],
    [
      "plain multiline URL continuation",
      ["      - run:", "          echo start &&", "          http://example.invalid || vitest run"],
    ],
    ["plain multiline word:val continuation", ["      - run: echo start &&", "          word:val || stryker run"]],
  ] as const) {
    const repo = createArchgateRepo(
      t,
      "SUP-008",
      "tests-through-superman",
      "0010-affected-analysis-and-change-aware-ci.md",
    );
    repo.write(
      ".github/workflows/ci.yml",
      ["name: ci", "jobs:", "  verify:", "    steps:", "      - run: src/main.ts gate ci", ...stepLines, ""].join("\n"),
    );
    const result = repo.check();
    assert.equal(result.status, 1, `${label}: ${result.output}`);
    assert.match(result.output, /run only through `superman gate` \(SUP-008\)/u, `${label}: ${result.output}`);
  }
});

test("SUP-008 ignores non-run YAML block scalars and requires nightly as a selected ternary branch", (t) => {
  const nonRunBlock = createArchgateRepo(
    t,
    "SUP-008",
    "tests-through-superman",
    "0010-affected-analysis-and-change-aware-ci.md",
  );
  nonRunBlock.write(
    ".github/workflows/ci.yml",
    [
      "name: ci",
      "jobs:",
      "  verify:",
      "    env:",
      "      DOC: |",
      "        schedule:",
      "        run: superman gate nightly",
      "    steps:",
      "      - run: src/main.ts gate ci --affected",
      "",
    ].join("\n"),
  );
  const nonRunResult = nonRunBlock.check();
  assert.equal(nonRunResult.status, 1, nonRunResult.output);
  assert.match(nonRunResult.output, /no scheduled workflow runs `superman gate nightly`/u);

  const nonSelectedNightly = createArchgateRepo(
    t,
    "SUP-008",
    "tests-through-superman",
    "0010-affected-analysis-and-change-aware-ci.md",
  );
  nonSelectedNightly.write(
    ".github/workflows/ci.yml",
    [
      "name: ci",
      "on:",
      "  schedule:",
      "    - cron: '17 2 * * *'",
      "jobs:",
      "  verify:",
      "    steps:",
      "      - run: src/main.ts gate ci --affected",
      `      - run: src/main.ts gate \${{ inputs.mode != 'nightly' && 'ci' || 'ci' }}`,
      "",
    ].join("\n"),
  );
  const nonSelectedResult = nonSelectedNightly.check();
  assert.equal(nonSelectedResult.status, 1, nonSelectedResult.output);
  assert.match(nonSelectedResult.output, /no scheduled workflow runs `superman gate nightly`/u);
});

test("SUP-004 staged check inventories all skills/*/SKILL.md and catches unchanged overages and total > 470", (t) => {
  const repo = createArchgateRepo(t, "SUP-004", "skill-size", "0007-overlay-context-budget.md");
  repo.write("skills/ship/SKILL.md", makeSkill("ship", 150));
  repo.write("skills/adr-rule/SKILL.md", makeSkill("adr-rule", 79));
  repo.write("skills/plan-critic/SKILL.md", makeSkill("plan-critic", 60));
  repo.write("skills/wiki-ingest/SKILL.md", makeSkill("wiki-ingest", 100));
  repo.write("skills/wiki-lint/SKILL.md", makeSkill("wiki-lint", 81));
  repo.git("add", "--all");
  repo.git("commit", "--quiet", "-m", "initial skills");

  repo.write("skills/adr-rule/SKILL.md", makeSkill("adr-rule", 80));
  repo.git("add", "skills/adr-rule/SKILL.md");

  const stagedResult = repo.check(["--staged"]);
  assert.equal(stagedResult.status, 1, stagedResult.output);
  assert.match(stagedResult.output, /wiki-lint has 81 lines; the budget is 80/u);
  assert.match(stagedResult.output, /Overlay skills total 471 lines; the budget is 470/u);

  const narrowedResult = repo.check(["skills/adr-rule/SKILL.md"]);
  assert.equal(narrowedResult.status, 1, narrowedResult.output);
  assert.match(narrowedResult.output, /wiki-lint has 81 lines; the budget is 80/u);
  assert.match(narrowedResult.output, /Overlay skills total 471 lines; the budget is 470/u);
});

test("SUP-002 bans node:child_process in src/exec.ts and aligns rule description with ADR 0016", async (t) => {
  const repo = createArchgateRepo(t, "SUP-002", "exec-boundary", "0003-zero-runtime-deps-typescript-only.md");
  repo.write("src/exec.ts", 'import { spawn } from "node:child_process";\nexport const run = spawn;\n');
  const blocked = repo.check();
  assert.equal(blocked.status, 1, blocked.output);
  assert.match(blocked.output, /node:child_process is not a Deno spawn API/u);

  repo.write("src/exec.ts", 'export function run() { return new Deno.Command("git", { args: ["status"] }); }\n');
  const allowed = repo.check();
  assert.equal(allowed.status, 0, allowed.output);

  const url = pathToFileURL(resolve(REPO_ROOT, ".archgate/adrs/SUP-002-exec-boundary.rules.ts"));
  const loaded = (await import(url.href)) as LoadedRuleSet;
  const description = loaded.default.rules["child-process-only-in-exec"]?.description ?? "";
  assert.doesNotMatch(description, /^Only src\/exec\.ts may import node:child_process$/u);
  assert.match(description, /ADR 0016/u);
});

test("GEN-001 requires the linked why-ADR frontmatter to declare Status: accepted", (t) => {
  const accepted = createArchgateRepo(t, "GEN-001", "adr-source", "0002-two-adr-tiers.md");
  assert.equal(accepted.check().status, 0);

  for (const [label, content, expected] of [
    ["proposed status", "---\nStatus: proposed\n---\n\n# Proposed\n", /Status "proposed".*Status: accepted/u],
    ["missing frontmatter", "# No frontmatter\n", /no YAML frontmatter.*Status: accepted/u],
    ["missing Status key", "---\nTitle: Example\n---\n\n# Missing\n", /must declare `Status: accepted`/u],
    ["duplicate Status key", "---\nStatus: accepted\nStatus: proposed\n---\n\n# Duplicate\n", /duplicate Status/u],
    [
      "indented nested Status key",
      "---\nmeta:\n  Status: accepted\n---\n\n# Nested\n",
      /must declare `Status: accepted`/u,
    ],
    [
      "indented block-scalar Status line",
      "---\nnotes: |\n  Status: accepted\n---\n\n# Block scalar\n",
      /must declare `Status: accepted`/u,
    ],
  ] as const) {
    const repo = createArchgateRepo(t, "GEN-001", "adr-source", "0002-two-adr-tiers.md");
    repo.write("docs/adr/0099-target.md", content);
    repo.write(
      ".archgate/adrs/SUP-099-linked.md",
      [
        "---",
        "id: SUP-099",
        "title: Linked rule",
        "domain: superman",
        "rules: false",
        "---",
        "",
        "Source: docs/adr/0099-target.md",
        "",
      ].join("\n"),
    );
    const result = repo.check();
    assert.equal(result.status, 1, `${label}: ${result.output}`);
    const parsed = JSON.parse(result.stdout) as { results: Array<{ violations: Array<{ message: string }> }> };
    const messages = parsed.results.flatMap((r) => r.violations.map((v) => v.message)).join("\n");
    assert.match(messages, expected, `${label}: ${messages}`);
  }
});

test("SUP-008 callback coverage exercises block/plain run blocks and schedule isolation", async (t) => {
  const sup008 = createCallbackRepo(t, {
    ".github/workflows/ci.yml": [
      "name: ci",
      "on:",
      "  schedule:",
      "    - cron: '0 2 * * *'",
      "jobs:",
      "  build:",
      "    steps:",
      "      - name: Run superman gate ci",
      "        run: |",
      "          echo schedule:",
      "          src/main.ts gate ci --affected",
      "      - run: |",
      "          # shell comment",
      "",
      `          src/main.ts gate \${{ github.event_name == 'schedule' && 'nightly' || 'ci' }}`,
      "        env:",
      "          FOO: bar",
      "      - run:",
      "          vitest run",
      "",
    ].join("\n"),
  });
  const directFindings = await sup008.check("SUP-008-tests-through-superman.rules.ts", "tests-only-through-superman");
  assert.equal(directFindings.length, 1);
  assert.equal(directFindings[0].line, 19);
  assert.deepEqual(await sup008.check("SUP-008-tests-through-superman.rules.ts", "nightly-full-run"), []);

  const sup008FakeSchedule = createCallbackRepo(t, {
    ".github/workflows/ci.yml": [
      "jobs:",
      "  build:",
      "    steps:",
      "      - run: |",
      "          schedule:",
      "          src/main.ts gate ci --affected",
      "      - run: src/main.ts gate nightly",
      "",
    ].join("\n"),
  });
  const fakeScheduleFindings = await sup008FakeSchedule.check(
    "SUP-008-tests-through-superman.rules.ts",
    "nightly-full-run",
  );
  assert.equal(fakeScheduleFindings.length, 1);
  assert.match(fakeScheduleFindings[0].message, /no scheduled workflow/u);
});

test("SUP-008 callback coverage exercises quoted keys, flow steps, non-run block scalars, and strict nightly expressions", async (t) => {
  const bypasses = createCallbackRepo(t, {
    ".github/workflows/ci.yml": [
      "name: ci",
      "on:",
      "  schedule:",
      "    - cron: '0 2 * * *'",
      "jobs:",
      "  build:",
      "    env:",
      "      DOC: >-",
      "        if: false",
      "        run: vitest run",
      "      LIST:",
      "        - |",
      "          if: false",
      "          run: stryker run",
      '      NOTE: "has { ignored } and \\"escaped\\" # not comment"',
      "      BROKEN: ${{ unclosed",
      "    steps:",
      "      - { name: 'a, b''c', env: { K: [1, 2] }, run: 'src/main.ts gate ''ci''' }",
      '      - "run": "vitest run"',
      "      - 'run': 'stryker run'",
      '      - { name: "step #1, {x}", run: vitest run }',
      "      - { name: empty, run: }",
      "      - { name: bypass, run: jscpd src,",
      "      - { jobs: { nested: { run: knip } } }",
      "      - run:",
      "          http://example.invalid || pytest",
      '      - run: echo "unterminated',
      '      - { name: "inert run: vitest", uses: actions/checkout@v4 }',
      `      - run: src/main.ts gate \${{ github.event_name == 'pull_request' && 'ci' || 'nightly' }}`,
      "      - { name: disabled, if: false }",
      "",
    ].join("\n"),
  });
  const direct = await bypasses.check("SUP-008-tests-through-superman.rules.ts", "tests-only-through-superman");
  assert.deepEqual(
    direct.map((f) => f.line),
    [19, 20, 21, 23, 24, 26],
  );
  const nightly = await bypasses.check("SUP-008-tests-through-superman.rules.ts", "nightly-full-run");
  assert.deepEqual(
    nightly.map((f) => f.line),
    [30],
  );
});

test("SUP-008 callback coverage rejects non-selected nightly expressions and non-run block schedule spoofing", async (t) => {
  const spoofed = createCallbackRepo(t, {
    ".github/workflows/ci.yml": [
      "jobs:",
      "  build:",
      "    env:",
      "      DOC: |2-",
      "        schedule:",
      "        run: superman gate nightly",
      "    steps:",
      "      - run: src/main.ts gate ci --affected",
      `      - run: src/main.ts gate \${{ inputs.mode != 'nightly' && 'ci' || 'ci' }}`,
      "",
    ].join("\n"),
  });
  const findings = await spoofed.check("SUP-008-tests-through-superman.rules.ts", "nightly-full-run");
  assert.equal(findings.length, 1);
  assert.match(findings[0].message, /no scheduled workflow/u);
});

test("SUP-004 callback coverage exercises globbed inventory with partial scopedFiles", async (t) => {
  const sup004 = createCallbackRepo(t, {
    "skills/ship/SKILL.md": makeSkill("ship", 150),
    "skills/adr-rule/SKILL.md": makeSkill("adr-rule", 80),
    "skills/plan-critic/SKILL.md": makeSkill("plan-critic", 60),
    "skills/wiki-ingest/SKILL.md": makeSkill("wiki-ingest", 100),
    "skills/wiki-lint/SKILL.md": makeSkill("wiki-lint", 81),
  });
  const sup004Findings = await sup004.check("SUP-004-skill-size.rules.ts", "skill-budget", {
    scopedFiles: ["skills/adr-rule/SKILL.md", "skills/deleted/SKILL.md"],
    frontmatter: {
      "skills/ship/SKILL.md": { "disable-model-invocation": true },
      "skills/adr-rule/SKILL.md": { "disable-model-invocation": true },
      "skills/plan-critic/SKILL.md": { "disable-model-invocation": true },
      "skills/wiki-ingest/SKILL.md": { "disable-model-invocation": true },
      "skills/wiki-lint/SKILL.md": { "disable-model-invocation": true },
    },
  });
  assert.deepEqual(
    sup004Findings.map((f) => f.message),
    ["wiki-lint has 81 lines; the budget is 80", "Overlay skills total 471 lines; the budget is 470"],
  );
});

test("GEN-001 callback coverage exercises source-accepted frontmatter status checks", async (t) => {
  const gen001 = createCallbackRepo(t, {
    "docs/adr/0001-ok.md": '---\r\nStatus: "accepted" # inline\r\n---\r\n# Ok\r\n',
    "docs/adr/0002-prop.md": "---\nStatus: 'proposed'\n---\n# Prop\n",
    "docs/adr/0003-nofm.md": "# No frontmatter\n",
    "docs/adr/0004-nostatus.md": "---\nOwner: team\n---\n# No status\n",
    "docs/adr/0005-dup.md": "---\nStatus: accepted\nStatus: accepted\n---\n# Dup\n",
    "docs/adr/0006-indented.md": "---\nnotes: |\n  Status: accepted\n---\n# Indented\n",
    ".archgate/adrs/A-ok.md": "---\nid: A-1\n---\nSource: docs/adr/0001-ok.md\n",
    ".archgate/adrs/B-prop.md": "Source: docs/adr/0002-prop.md\n",
    ".archgate/adrs/C-nofm.md": "Source: docs/adr/0003-nofm.md\n",
    ".archgate/adrs/D-nostatus.md": "Source: docs/adr/0004-nostatus.md\n",
    ".archgate/adrs/E-dup.md": "Source: docs/adr/0005-dup.md\n",
    ".archgate/adrs/F-missing.md": "Source: docs/adr/9999-missing.md\n",
    ".archgate/adrs/G-bad.md": "# No source line\n",
    ".archgate/adrs/H-indented.md": "Source: docs/adr/0006-indented.md\n",
  });
  const gen001Findings = await gen001.check("GEN-001-adr-source.rules.ts", "source-accepted", {
    scopedFiles: [
      ".archgate/adrs/A-ok.md",
      ".archgate/adrs/B-prop.md",
      ".archgate/adrs/C-nofm.md",
      ".archgate/adrs/D-nostatus.md",
      ".archgate/adrs/E-dup.md",
      ".archgate/adrs/F-missing.md",
      ".archgate/adrs/G-bad.md",
      ".archgate/adrs/H-indented.md",
    ],
  });
  assert.deepEqual(
    gen001Findings.map((f) => f.file),
    [
      ".archgate/adrs/B-prop.md",
      ".archgate/adrs/C-nofm.md",
      ".archgate/adrs/D-nostatus.md",
      ".archgate/adrs/E-dup.md",
      ".archgate/adrs/H-indented.md",
    ],
  );
});

test("SUP-012 rejects minimumReleaseAgeExclude across package.json, pnpm-workspace.yaml, and .npmrc", (t) => {
  for (const [label, file, content] of [
    [
      "package.json pnpm.minimumReleaseAgeExclude",
      "package.json",
      JSON.stringify({ name: "fixture", pnpm: { minimumReleaseAgeExclude: ["knip"] } }),
    ],
    [
      "package.json nested kebab key",
      "package.json",
      JSON.stringify({ name: "fixture", pnpm: { "minimum-release-age-exclude": ["knip"] } }),
    ],
    ["pnpm-workspace.yaml", "pnpm-workspace.yaml", "packages:\n  - .\nminimumReleaseAgeExclude:\n  - knip\n"],
    [
      "pnpm-workspace.yaml flow mapping",
      "pnpm-workspace.yaml",
      '{ packages: ["."], minimumReleaseAgeExclude: ["knip"] }\n',
    ],
    ["pnpm-workspace.yml", "pnpm-workspace.yml", "'minimum-release-age-exclude':\n  - knip\n"],
    ["pnpm-workspace.yml compact flow mapping", "pnpm-workspace.yml", '{"minimum-release-age-exclude":["knip"]}\n'],
    [".npmrc kebab key", ".npmrc", "ignore-scripts=true\nminimum-release-age-exclude=knip\n"],
    ["nested .npmrc array key", "packages/a/.npmrc", "minimumReleaseAgeExclude[]=knip\n"],
  ] as const) {
    const repo = createArchgateRepo(
      t,
      "SUP-012",
      "no-release-age-exclude",
      "0022-tool-pin-upgrades-respect-minimum-release-age.md",
    );
    repo.write(file, content);
    const result = repo.check();
    assert.equal(result.status, 1, `${label}: ${result.output}`);
    assert.match(result.output, /minimumReleaseAgeExclude is forbidden/u, `${label}: ${result.output}`);
  }

  const clean = createArchgateRepo(
    t,
    "SUP-012",
    "no-release-age-exclude",
    "0022-tool-pin-upgrades-respect-minimum-release-age.md",
  );
  clean.write("package.json", JSON.stringify({ name: "fixture", description: "never use minimumReleaseAgeExclude" }));
  clean.write("pnpm-workspace.yaml", "packages:\n  - .\n# minimumReleaseAgeExclude:\n");
  clean.write(".npmrc", "ignore-scripts=true\n# minimum-release-age-exclude=knip\n; minimumReleaseAgeExclude=knip\n");
  const cleanResult = clean.check();
  assert.equal(cleanResult.status, 0, cleanResult.output);
});

test("SUP-012 callback coverage exercises all branches including clean package.json, flow YAML, arrays, null values, and unmatched files", async (t) => {
  const repo = createCallbackRepo(t, {
    "package.json": JSON.stringify({
      name: "fixture",
      nested: [null, "text", { minimumReleaseAgeExclude: ["knip"] }],
    }),
    "packages/clean/package.json": JSON.stringify({
      name: "clean",
      nested: [null, "text", { safe: true }],
    }),
    "pnpm-workspace.yaml": "packages:\n  - .\n# minimumReleaseAgeExclude:\nminimumReleaseAgeExclude:\n  - knip\n",
    "pnpm-workspace.yml": '{ packages: ["."], minimumReleaseAgeExclude: ["knip"] }\n',
    ".npmrc": "; minimum-release-age-exclude=knip\nminimum-release-age-exclude=knip # inline\n",
    "README.md": "minimumReleaseAgeExclude\n",
  });
  const findings = await repo.check("SUP-012-no-release-age-exclude.rules.ts", "no-release-age-exclude");
  assert.deepEqual(
    findings.map(({ file, line }) => [file, line]),
    [
      ["package.json", undefined],
      ["pnpm-workspace.yaml", 4],
      ["pnpm-workspace.yml", 1],
      [".npmrc", 2],
    ],
  );
});

function validPublishablePackageJson(version = "0.1.0"): Record<string, unknown> {
  return {
    name: "superman-ai",
    version,
    license: "MIT",
    author: { name: "r3dlex" },
    type: "module",
    engines: { node: ">=26" },
    bin: { superman: "bin/superman.mjs" },
    exports: { "./package.json": "./package.json" },
    files: ["LICENSE", "README.md", "bin/superman.mjs"],
    publishConfig: { access: "public", provenance: true },
    scripts: { test: "vitest run", lint: "biome ci" },
    dependencies: {},
  };
}

function validNpmReleaseManifest(): Record<string, unknown> {
  return JSON.parse(readFileSync(join(REPO_ROOT, ".superman/release/manifest.json"), "utf8")) as Record<
    string,
    unknown
  >;
}

test("SUP-001 accepts publishable superman-ai package.json without optionalDependencies and rejects any optionalDependencies entry", async (t) => {
  const cleanArch = createArchgateRepo(t, "SUP-001", "zero-runtime-deps", "0003-zero-runtime-deps-typescript-only.md");
  cleanArch.write("package.json", JSON.stringify(validPublishablePackageJson("0.1.0"), null, 2));
  assert.equal(cleanArch.check().status, 0);

  const badArch = createArchgateRepo(t, "SUP-001", "zero-runtime-deps", "0003-zero-runtime-deps-typescript-only.md");
  badArch.write(
    "package.json",
    JSON.stringify({
      ...validPublishablePackageJson("0.1.0"),
      optionalDependencies: {
        "superman-ai-darwin-arm64": "0.1.0",
        chalk: "5.3.0",
      },
    }),
  );
  const badRes = badArch.check();
  assert.equal(badRes.status, 1, badRes.output);
  const sup001Messages = JSON.stringify(JSON.parse(badRes.stdout).results);
  assert.match(sup001Messages, /Runtime dependency \\"superman-ai-darwin-arm64\\" in optionalDependencies/u);
  assert.match(sup001Messages, /Runtime dependency \\"chalk\\" in optionalDependencies/u);

  const cb = createCallbackRepo(t, {
    "package.json": JSON.stringify(validPublishablePackageJson("0.1.0")),
  });
  assert.deepEqual(await cb.check("SUP-001-zero-runtime-deps.rules.ts", "no-runtime-deps"), []);

  cb.write(
    "package.json",
    JSON.stringify({
      ...validPublishablePackageJson("0.1.0"),
      optionalDependencies: { "superman-ai-darwin-arm64": "0.1.0" },
    }),
  );
  assert.deepEqual(
    (await cb.check("SUP-001-zero-runtime-deps.rules.ts", "no-runtime-deps")).map((f) => f.message),
    ['Runtime dependency "superman-ai-darwin-arm64" in optionalDependencies'],
  );
});

test("SUP-017 enforces publishable package.json without optionalDependencies, release npmPackages allowlist, and launcher safety under pinned Archgate", (t) => {
  const clean = createArchgateRepo(
    t,
    "SUP-017",
    "npm-cli-artifacts",
    "0027-npm-cli-and-merge-authorized-automated-release.md",
  );
  clean.write("plugin.json", JSON.stringify({ name: "superman", version: "0.1.0" }));
  clean.write("package.json", JSON.stringify(validPublishablePackageJson("0.1.0"), null, 2));
  clean.write(".superman/release/manifest.json", JSON.stringify(validNpmReleaseManifest(), null, 2));
  clean.write("src/templates/npmLauncher.ts", readFileSync(join(REPO_ROOT, "src/templates/npmLauncher.ts"), "utf8"));
  clean.write("src/release/npmPackages.ts", readFileSync(join(REPO_ROOT, "src/release/npmPackages.ts"), "utf8"));
  const ok = clean.check();
  assert.equal(ok.status, 0, ok.output);

  const broken = createArchgateRepo(
    t,
    "SUP-017",
    "npm-cli-artifacts",
    "0027-npm-cli-and-merge-authorized-automated-release.md",
  );
  broken.write("plugin.json", JSON.stringify({ name: "superman", version: "0.2.0" }));
  broken.write(
    "package.json",
    JSON.stringify({
      ...validPublishablePackageJson("0.1.0"),
      private: true,
      optionalDependencies: { "superman-ai-darwin-arm64": "0.1.0" },
      scripts: { postinstall: "node fetch-binary.mjs" },
    }),
  );
  broken.write(
    ".superman/release/manifest.json",
    JSON.stringify({ distribution: { channels: ["github-release-source"] }, allowlist: {} }),
  );
  broken.write(
    "src/templates/npmLauncher.ts",
    'import { get } from "node:https";\nimport { execSync } from "node:child_process";\nexport const h = { postinstall: "run", a: get, b: execSync("id") };\n',
  );
  const bad = broken.check();
  assert.equal(bad.status, 1, bad.output);
  const messages = (JSON.parse(bad.stdout).results as Array<{ violations: Array<{ message: string }> }>)
    .flatMap((r) => r.violations.map((v) => v.message))
    .join("\n");
  assert.match(messages, /must omit private/u);
  assert.match(messages, /must omit optionalDependencies/u);
  assert.match(messages, /disagrees with canonical plugin\.json version "0\.2\.0"/u);
  assert.match(messages, /scripts\.postinstall is forbidden/u);
  assert.match(messages, /Runtime download or network API is forbidden/u);
  assert.match(messages, /Shell-spawning child_process API/u);
  assert.match(messages, /Lifecycle script or publication-authority escalation is forbidden/u);
  assert.match(messages, /release manifest must declare top-level npmPackages policy/u);
});

test("SUP-017 callback coverage exercises all publishable-launcher-manifest branches", async (t) => {
  const cb = createCallbackRepo(t, {
    "package.json": JSON.stringify({
      ...validPublishablePackageJson("0.1.0"),
      scripts: undefined,
      dependencies: undefined,
    }),
    "README.md": "ignored\n",
  });
  assert.deepEqual(
    await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "publishable-launcher-manifest", {
      scopedFiles: ["README.md"],
    }),
    [],
  );
  assert.deepEqual(await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "publishable-launcher-manifest"), []);

  cb.write("plugin.json", JSON.stringify({ version: "0.1.0" }));
  cb.write("package.json", JSON.stringify(validPublishablePackageJson("0.1.0")));
  assert.deepEqual(await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "publishable-launcher-manifest"), []);

  cb.write("plugin.json", "[]");
  assert.deepEqual(await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "publishable-launcher-manifest"), []);
  cb.write("package.json", "[]");
  assert.equal((await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "publishable-launcher-manifest")).length, 1);

  cb.write("plugin.json", JSON.stringify({ version: "0.2.0" }));
  cb.write(
    "package.json",
    JSON.stringify({
      name: "wrong",
      version: "0.1.0",
      private: false,
      license: "Apache-2.0",
      type: "commonjs",
      author: "wrong",
      engines: null,
      bin: {},
      exports: {},
      files: [],
      main: "index.js",
      publishConfig: {},
      optionalDependencies: { "superman-ai-darwin-arm64": "0.1.0" },
      peerDependencies: { chalk: "5.3.0" },
      dependencies: { chalk: "5.3.0" },
      scripts: "not-an-object",
    }),
  );
  assert.equal((await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "publishable-launcher-manifest")).length, 16);

  cb.write(
    "package.json",
    JSON.stringify({
      ...validPublishablePackageJson("0.1.0"),
      version: "0.1.0-alpha.1",
      imports: { "#x": "./x.js" },
      scripts: { prepublishOnly: "echo nope", test: "vitest run" },
    }),
  );
  assert.equal((await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "publishable-launcher-manifest")).length, 3);

  cb.write(
    "package.json",
    JSON.stringify({
      ...validPublishablePackageJson("0.1.0"),
      version: 123,
    }),
  );
  assert.equal((await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "publishable-launcher-manifest")).length, 1);
});

test("SUP-017 callback coverage exercises all npm-release-allowlist and npm-launcher-safety branches", async (t) => {
  const cb = createCallbackRepo(t, {
    ".superman/release/manifest.json": JSON.stringify(validNpmReleaseManifest()),
    "src/templates/npmLauncher.ts": 'export const safe = "ok";\n',
    "README.md": "ignored\n",
  });
  assert.deepEqual(
    await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "npm-release-allowlist", { scopedFiles: ["README.md"] }),
    [],
  );
  assert.deepEqual(await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "npm-release-allowlist"), []);
  assert.deepEqual(await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "npm-launcher-safety"), []);

  cb.write(".superman/release/manifest.json", "[]");
  assert.equal((await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "npm-release-allowlist")).length, 1);

  cb.write(".superman/release/manifest.json", JSON.stringify({ distribution: null, allowlist: null }));
  assert.equal((await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "npm-release-allowlist")).length, 3);

  cb.write(
    ".superman/release/manifest.json",
    JSON.stringify({
      ...validNpmReleaseManifest(),
      distribution: {
        channels: ["github-release-source", "github-release-binary", "npm-cli"],
        jsrDistribution: true,
        nodeFallback: false,
      },
      allowlist: { forbiddenExclusions: [] },
    }),
  );
  assert.equal((await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "npm-release-allowlist")).length, 2);

  cb.write(
    ".superman/release/manifest.json",
    JSON.stringify({
      ...validNpmReleaseManifest(),
      distribution: {
        channels: ["github-release-source", "github-release-binary", "npm-cli"],
        jsrDistribution: false,
        nodeFallback: true,
      },
    }),
  );
  assert.equal((await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "npm-release-allowlist")).length, 1);

  cb.write(
    ".superman/release/manifest.json",
    JSON.stringify({
      ...validNpmReleaseManifest(),
      npmPackages: { schema: "wrong", launcher: {}, platformPackages: {} },
    }),
  );
  assert.equal((await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "npm-release-allowlist")).length, 3);

  cb.write(
    "src/release/npmPackages.ts",
    'const a = fetch("https://registry.npmjs.org");\nspawnSync("sh", ["-c", "id"]);\nchild_process.exec("uname");\nconst p = { publicationAuthorityGranted: true };\n',
  );
  assert.equal((await cb.check("SUP-017-npm-cli-artifacts.rules.ts", "npm-launcher-safety")).length, 4);
});
