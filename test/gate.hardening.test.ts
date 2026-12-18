import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { run } from "../src/cli.ts";
import { nodeHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function gate(cwd: string) {
  return run(["gate", "pre-commit"], { cwd, host: nodeHost(), env: { ...process.env, ARCHGATE_BIN: undefined } });
}

type ToolCall = { argv: string[]; cwd: string; env: Record<string, string>; staged: string[] };

function fixture(options: { branch?: string; gates?: Record<string, unknown> } = {}): {
  cwd: string;
  calls: string;
} {
  const directory = initRepo("superman-gate-hard-");
  directories.push(directory);
  mkdirSync(join(directory, "src"), { recursive: true });
  mkdirSync(join(directory, "tools"), { recursive: true });
  const calls = join(directory, "calls.jsonl");
  mkdirSync(join(directory, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(directory, "node_modules", ".bin", "archgate"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  writeFileSync(
    join(directory, "tools", "fake.mjs"),
    `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
const staged = execFileSync("git", ["diff", "--cached", "--name-only", "-z"], { encoding: "utf8" })
  .split("\\0").filter(Boolean);
const call = { argv: process.argv.slice(2), cwd: process.cwd(), env: process.env, staged };
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(call) + "\\n");
process.exit(0);
`,
  );
  writeFileSync(
    join(directory, "package.json"),
    '{\n  "name": "fixture",\n  "description": "before",\n  "packageManager": "pnpm@12.16.1"\n}\n',
  );
  writeFileSync(join(directory, "src", "a.ts"), "export const a = 1;\n");
  const gates = options.gates ?? {
    typecheck: ["node", "tools/fake.mjs", "typecheck"],
    lint: ["node", "tools/fake.mjs", "lint"],
    lintStaged: ["node", "tools/fake.mjs", "lint", "--staged", "--no-errors-on-unmatched"],
    test: ["node", "tools/fake.mjs", "test"],
    testRelated: ["node", "tools/fake.mjs", "testRelated"],
    knip: { enabled: false },
    jscpd: { enabled: false },
    archgate: { strict: false },
  };
  writeFileSync(
    join(directory, "superman.config.json"),
    `${JSON.stringify(
      {
        $schema: "file:///release/schema/config.v1.json",
        version: 1,
        forge: {
          kind: "github",
          repo: "r3dlex/superman",
          baseBranch: "main",
          requiredChecks: [
            { workflow: ".github/workflows/superman.yml", job: "gates (macos-15)", app: "github-actions" },
          ],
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
        gates,
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(join(directory, "lefthook.yml"), "min_version: 2.2.2\n");
  git(directory, "add", "-A");
  git(directory, "commit", "-qm", "init");
  if (options.branch) git(directory, "checkout", "-qb", options.branch);
  return { cwd: directory, calls };
}

function calls(path: string): ToolCall[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line: string) => JSON.parse(line) as ToolCall);
}

function stage(cwd: string, path: string): void {
  git(cwd, "add", "--", path);
}

test("G4 refuses newline-containing and case-variant protected paths on a ticket branch", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  mkdirSync(join(cwd, ".archgate"), { recursive: true });
  mkdirSync(join(cwd, ".superman", "hooks"), { recursive: true });
  writeFileSync(join(cwd, ".archgate", "a\nb.ts"), "export const x = 1;\n");
  writeFileSync(join(cwd, ".superman", "hooks", "pre\ncommit"), "#!/usr/bin/env deno\n");
  stage(cwd, ".archgate/a\nb.ts");
  stage(cwd, ".superman/hooks/pre\ncommit");

  const newlineResult = await gate(cwd);
  expect(newlineResult.code).toBe(1);
  expect(newlineResult.stderr).toContain(".archgate/a\nb.ts");
  expect(newlineResult.stderr).toContain(".superman/hooks/pre\ncommit");

  const caseRepo = fixture({ branch: "ticket/demo-01" });
  mkdirSync(join(caseRepo.cwd, ".Archgate"), { recursive: true });
  writeFileSync(join(caseRepo.cwd, ".Archgate", "rule.ts"), "export const x = 1;\n");
  stage(caseRepo.cwd, ".Archgate/rule.ts");
  const caseResult = await gate(caseRepo.cwd);
  expect(caseResult.code).toBe(1);
  expect(caseResult.stderr).toContain(".Archgate/rule.ts");
});

test("G4 fails closed when staged package.json is invalid JSON even without base pointers", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "package.json"), '{\n  "name": "fixture"\n}\n');
  git(cwd, "add", "package.json");
  git(cwd, "commit", "-qm", "no protected fields");
  writeFileSync(join(cwd, "package.json"), "{ invalid json");
  stage(cwd, "package.json");

  const result = await gate(cwd);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("package.json");
  expect(result.stderr).toContain("invalid JSON");
});

test("G4 refuses staged edits to files pulled in by effective config closures", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  mkdirSync(join(cwd, "config"), { recursive: true });
  mkdirSync(join(cwd, "packages", "sub"), { recursive: true });
  mkdirSync(join(cwd, ".archgate"), { recursive: true });
  writeFileSync(join(cwd, "config", "ts-leaf.json"), '{"compilerOptions":{"strict":true}}\n');
  writeFileSync(join(cwd, "config", "ts-base.json"), '{"extends":"./ts-leaf.json"}\n');
  writeFileSync(
    join(cwd, "tsconfig.json"),
    '{"extends":"./config/ts-base.json","references":[{"path":"./packages/sub"}],"include":["src/**/*.ts"]}\n',
  );
  writeFileSync(join(cwd, "packages", "sub", "tsconfig.json"), '{"extends":"../../config/sub-base.json"}\n');
  writeFileSync(join(cwd, "config", "sub-base.json"), '{"compilerOptions":{}}\n');
  writeFileSync(join(cwd, "biome.jsonc"), '// comment\n{"extends":["./config/biome-base.jsonc"]}\n');
  writeFileSync(join(cwd, "config", "biome-base.jsonc"), '{"linter":{"enabled":true}}\n');
  writeFileSync(join(cwd, ".archgate", "config.json"), '{"include":["../config/archgate-extra.json"]}\n');
  writeFileSync(join(cwd, "config", "archgate-extra.json"), "{}\n");
  writeFileSync(join(cwd, "vitest.config.ts"), 'import "./config/vitest-shared.ts";\nexport default {};\n');
  writeFileSync(join(cwd, "config", "vitest-shared.ts"), "export const shared = 1;\n");
  writeFileSync(join(cwd, "lefthook.yml"), "min_version: 2.2.2\nextends:\n  - ./config/lefthook-extra.yml\n");
  writeFileSync(join(cwd, "config", "lefthook-extra.yml"), "pre-commit: {}\n");
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "effective configs");

  // Unrelated source listed in tsconfig.include is NOT protected.
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  expect((await gate(cwd)).code).toBe(0);
  git(cwd, "reset", "-q", "HEAD", "--", "src/a.ts");

  // Even if someone modifies tsconfig.json unstaged, the index copy still protects its closure.
  writeFileSync(join(cwd, "config/ts-base.json"), `${readFileSync(join(cwd, "config/ts-base.json"), "utf8")}\n`);
  writeFileSync(join(cwd, "tsconfig.json"), "{}\n");
  stage(cwd, "config/ts-base.json");
  const unstagedBypass = await gate(cwd);
  expect(unstagedBypass.code).toBe(1);
  expect(unstagedBypass.stderr).toContain("config/ts-base.json");
  git(cwd, "reset", "-q", "HEAD", "--", "config/ts-base.json");
  git(cwd, "checkout", "--", "config/ts-base.json", "tsconfig.json");

  const targets = [
    "config/ts-leaf.json",
    "config/sub-base.json",
    "config/biome-base.jsonc",
    "config/archgate-extra.json",
    "config/vitest-shared.ts",
    "config/lefthook-extra.yml",
  ];
  for (const target of targets) {
    writeFileSync(join(cwd, target), `${readFileSync(join(cwd, target), "utf8")}\n`);
  }
  git(cwd, "add", "--", ...targets);
  const result = await gate(cwd);
  expect(result.code).toBe(1);
  for (const target of targets) expect(result.stderr, target).toContain(target);
});

test("polyglot config without testRelated runs G2 tests and G9 via gates.test", async () => {
  const { cwd, calls: callsPath } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      test: ["node", "tools/fake.mjs", "test"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  });
  writeFileSync(join(cwd, "src", "app.ex"), "defmodule App, do: :ok\n");
  stage(cwd, "src/app.ex");

  const result = await gate(cwd);
  expect(result.code, result.stderr).toBe(0);
  const recorded = calls(callsPath);
  expect(recorded.some((call) => call.argv.length === 1 && call.argv[0] === "test")).toBe(true);
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  const name = readdirSync(directory)
    .filter((entry) => entry.startsWith("gate.pre-commit-"))
    .sort()
    .at(-1);
  const parsed = JSON.parse(readFileSync(join(directory, name ?? ""), "utf8")) as {
    results: { gate: string; status: string }[];
  };
  expect(parsed.results.find((entry) => entry.gate === "G2 tests")?.status).toBe("pass");
  expect(parsed.results.find((entry) => entry.gate === "G9")?.status).toBe("pass");
});

test("G4 catches deletions of effective-config targets and allows src/ when base tsconfig has include", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  mkdirSync(join(cwd, "cfg"), { recursive: true });
  writeFileSync(join(cwd, "cfg", "leaf.json"), '{"compilerOptions":{"strict":true}}\n');
  writeFileSync(join(cwd, "cfg", "base.json"), '{"extends":"./leaf.json","include":["../src/**/*.ts"]}\n');
  writeFileSync(join(cwd, "tsconfig.json"), '{"extends":"./cfg/base"}\n');
  writeFileSync(join(cwd, "cfg", "stryker-ts.json"), '{"compilerOptions":{}}\n');
  writeFileSync(join(cwd, "stryker.config.json"), '{"tsconfigFile":"cfg/stryker-ts.json"}\n');
  writeFileSync(join(cwd, "base.json"), '{"compilerOptions":{}}\n');
  mkdirSync(join(cwd, "src", "nested"), { recursive: true });
  writeFileSync(join(cwd, "src", "nested", "base.json"), '{"ok":true}\n');
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", "effective deletion setup");

  // 1. Editing src/a.ts MUST still pass even though cfg/base.json has "include": ["../src/**/*.ts"].
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  expect((await gate(cwd)).code).toBe(0);
  git(cwd, "reset", "-q", "HEAD", "--", "src/a.ts");
  git(cwd, "checkout", "--", "src/a.ts");

  // 2. Deleting a non-dot stryker tsconfigFile ref MUST be refused by G4.
  git(cwd, "rm", "-q", "cfg/stryker-ts.json");
  const delNonDot = await gate(cwd);
  expect(delNonDot.code).toBe(1);
  expect(delNonDot.stderr).toContain("cfg/stryker-ts.json");
  git(cwd, "reset", "-q", "HEAD", "--", "cfg/stryker-ts.json");
  git(cwd, "checkout", "--", "cfg/stryker-ts.json");

  // 3. Deleting an extensionless extends target AND editing its transitive leaf MUST both be refused by G4.
  git(cwd, "rm", "-q", "cfg/base.json");
  writeFileSync(join(cwd, "cfg", "leaf.json"), '{"compilerOptions":{"strict":false}}\n');
  stage(cwd, "cfg/leaf.json");
  const delTransitive = await gate(cwd);
  expect(delTransitive.code).toBe(1);
  expect(delTransitive.stderr).toContain("cfg/base.json");
  expect(delTransitive.stderr).toContain("cfg/leaf.json");
  git(cwd, "reset", "-q", "HEAD", "--", "cfg/base.json", "cfg/leaf.json");
  git(cwd, "checkout", "--", "cfg/base.json", "cfg/leaf.json");

  // 4. Unparsable protected config fails closed on G4.
  writeFileSync(join(cwd, "tsconfig.json"), "{ invalid");
  git(cwd, "add", "tsconfig.json");
  git(cwd, "commit", "-qm", "corrupt base tsconfig");
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 3;\n");
  stage(cwd, "src/a.ts");
  const invalidCfg = await gate(cwd);
  expect(invalidCfg.code).toBe(1);
  expect(invalidCfg.stderr).toContain("tsconfig.json");
  expect(invalidCfg.stderr).toContain("invalid config JSON");
});

test("G4 refuses protected-field symlink typechange, case alias, and merge-added pointer removal", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  // Start with a base package.json that has no protected pointers so symlink bypass would have passed before.
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "demo" }));
  git(cwd, "add", "package.json");
  git(cwd, "commit", "-qm", "base package without protected fields");

  // 1. Replace package.json with a symlink whose target string is valid JSON -> status T / mode 120000.
  rmSync(join(cwd, "package.json"));
  symlinkSync('{"name":"demo"}', join(cwd, "package.json"));
  stage(cwd, "package.json");
  const sym = await gate(cwd);
  expect(sym.code).toBe(1);
  expect(sym.stderr).toContain("non-regular file mode");
  git(cwd, "reset", "-q", "HEAD", "--", "package.json");
  rmSync(join(cwd, "package.json"));
  git(cwd, "checkout", "--", "package.json");

  // 2. Stage a case-variant Package.json entry in the index -> G4 fails closed.
  const oid = git(cwd, "hash-object", "-w", "package.json");
  git(cwd, "update-index", "--add", "--cacheinfo", `100644,${oid},Package.json`);
  const alias = await gate(cwd);
  expect(alias.code).toBe(1);
  expect(alias.stderr).toContain("case/Unicode alias");
  git(cwd, "rm", "--cached", "-q", "Package.json");

  // 3. Merge where HEAD lacks package.json, MERGE_HEAD sets packageManager, and staged A strips it.
  git(cwd, "checkout", "-qb", "side");
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "demo", packageManager: "pnpm@12.0.0" }));
  git(cwd, "add", "package.json");
  git(cwd, "commit", "-qm", "side with packageManager");
  const sideSha = git(cwd, "rev-parse", "HEAD");

  git(cwd, "checkout", "-q", "ticket/demo-01");
  git(cwd, "rm", "-q", "package.json");
  git(cwd, "commit", "-qm", "head without package.json");
  writeFileSync(join(cwd, git(cwd, "rev-parse", "--git-path", "MERGE_HEAD")), `${sideSha}\n`);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "demo" }));
  stage(cwd, "package.json");
  const merged = await gate(cwd);
  expect(merged.code).toBe(1);
  expect(merged.stderr).toContain("package.json /packageManager");
});
