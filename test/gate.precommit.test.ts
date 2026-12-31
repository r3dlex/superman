import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import type { ExecHost } from "../src/exec.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { toolEnvironment } from "../src/toolEnv.ts";
import { RELEASE_VERSION } from "../src/version.ts";
import { type Call, nodeHost, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const directories: string[] = [];
let savedArchgateBin: string | undefined;
beforeEach(() => {
  savedArchgateBin = process.env.ARCHGATE_BIN;
  delete process.env.ARCHGATE_BIN;
});
afterEach(() => {
  if (savedArchgateBin === undefined) delete process.env.ARCHGATE_BIN;
  else process.env.ARCHGATE_BIN = savedArchgateBin;
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

type GateSpec = {
  typecheck?: string[] | string[][];
  lint?: string[];
  lintStaged?: string[];
  test?: string[];
  testRelated?: string[];
  knip?: { enabled: boolean } | false;
  jscpd?: { enabled: boolean; minTokens?: number } | false;
  mutation?: { enabled: boolean; tool?: string; engines?: unknown[] } | false;
  archgate?: { strict: boolean } | false;
};

function fixture(options: { branch?: string; gates?: GateSpec; branches?: boolean; unborn?: boolean } = {}): {
  cwd: string;
} {
  const directory = initRepo("superman-gate-");
  directories.push(directory);
  mkdirSync(join(directory, "src"), { recursive: true });
  mkdirSync(join(directory, "tools"), { recursive: true });
  mkdirSync(join(directory, "node_modules", ".bin"), { recursive: true });
  writeFileSync(join(directory, "node_modules", ".bin", "archgate"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  writeFileSync(join(directory, "tools", "fake.mjs"), "#!/usr/bin/env node\nprocess.exit(0);\n");
  writeFileSync(join(directory, "package.json"), '{\n  "name": "fixture",\n  "packageManager": "pnpm@12.16.1"\n}\n');
  writeFileSync(join(directory, "src", "a.ts"), "export const a = 1;\n");
  const gates: GateSpec = options.gates ?? {
    typecheck: ["node", "tools/fake.mjs", "typecheck"],
    lint: ["node", "tools/fake.mjs", "lint"],
    lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
    test: ["node", "tools/fake.mjs", "test"],
    testRelated: ["node", "tools/fake.mjs", "testRelated"],
    knip: { enabled: false },
    jscpd: { enabled: false },
    archgate: { strict: false },
  };
  const gateConfig: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(gates)) {
    if (value === false) continue;
    gateConfig[key] = value;
  }
  const config: Record<string, unknown> = {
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
    gates: gateConfig,
  };
  if (options.branches !== false) config.branches = { spec: "spec/{slug}", ticket: "ticket/{slug}-{nn}" };
  writeFileSync(join(directory, "superman.config.json"), `${JSON.stringify(config, null, 2)}\n`);
  writeFileSync(join(directory, "lefthook.yml"), "min_version: 2.2.2\n");
  git(directory, "add", "-A");
  if (!options.unborn) git(directory, "commit", "-qm", "init");
  if (options.branch) git(directory, "checkout", "-qb", options.branch);
  return { cwd: directory };
}

function stage(cwd: string, path: string): void {
  git(cwd, "add", "--", path);
}

function receipt(cwd: string): Record<string, unknown> {
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  const name = readdirSync(directory)
    .filter((entry) => entry.startsWith("gate.pre-commit-"))
    .sort()
    .at(-1);
  return JSON.parse(readFileSync(join(directory, name ?? ""), "utf8")) as Record<string, unknown>;
}

const DURATION_ARITHMETIC_CEILING_MS = 100_000;

test("the receipt records the prKind for a ticket branch and omits it on main", async () => {
  const ticket = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(ticket.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(ticket.cwd, "src/a.ts");
  expect((await preCommit(ticket.cwd, { host: nodeHost() })).code).toBe(0);
  expect(receipt(ticket.cwd).prKind).toBe("ticket");

  const main = fixture({});
  writeFileSync(join(main.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(main.cwd, "src/a.ts");
  expect((await preCommit(main.cwd, { host: nodeHost() })).code).toBe(0);
  expect(receipt(main.cwd)).not.toHaveProperty("prKind");
});

test("a spec and a chore branch record their prKind", async () => {
  const spec = fixture({ branch: "spec/demo" });
  writeFileSync(join(spec.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(spec.cwd, "src/a.ts");
  expect((await preCommit(spec.cwd, { host: nodeHost() })).code).toBe(0);
  expect(receipt(spec.cwd).prKind).toBe("spec");

  const chore = fixture({ branch: "chore/cleanup" });
  writeFileSync(join(chore.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(chore.cwd, "src/a.ts");
  expect((await preCommit(chore.cwd, { host: nodeHost() })).code).toBe(0);
  expect(receipt(chore.cwd).prKind).toBe("chore");
});

test("the default branch templates apply when branches is unset", async () => {
  const spec = fixture({ branch: "spec/demo", branches: false });
  writeFileSync(join(spec.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(spec.cwd, "src/a.ts");
  expect((await preCommit(spec.cwd, { host: nodeHost() })).code).toBe(0);
  expect(receipt(spec.cwd).prKind).toBe("spec");
});

test("preCommit reports ok and records a bounded non-epoch duration for a passing gate", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  let ticks = 0;
  const base = Date.parse("2026-12-03T00:00:00.000Z");
  const result = await preCommit(cwd, {
    host: nodeHost(),
    now: () => new Date(base + (ticks++ === 0 ? 0 : 25)),
  });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("gate pre-commit: ok");
  const entry = receipt(cwd);
  expect(entry.tools).toMatchObject({ superman: RELEASE_VERSION });
  expect(entry.durationMs).toBe(25);
  expect(entry.durationMs as number).toBeLessThan(DURATION_ARITHMETIC_CEILING_MS);
  expect(entry.headSha).toBe(git(cwd, "rev-parse", "HEAD"));
  const checks = entry.results as { gate: string; durationMs?: number }[];
  const archgate = checks.find((check) => check.gate === "G1");
  expect(archgate?.durationMs as number).toBeLessThan(DURATION_ARITHMETIC_CEILING_MS);
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  const names = readdirSync(directory).filter((name) => name.startsWith("gate.pre-commit-"));
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(/^gate\.pre-commit-[0-9a-f]{40}-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/);
});

test("preCommit records a bounded non-epoch duration on a refusal receipt", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "lefthook.yml"), "min_version: 2.2.2\npre-commit: {}\n");
  stage(cwd, "lefthook.yml");
  expect((await preCommit(cwd, { host: nodeHost() })).code).toBe(1);
  expect(receipt(cwd).durationMs as number).toBeLessThan(DURATION_ARITHMETIC_CEILING_MS);
});

test("the first failing test command is the gate outcome", async () => {
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "-e", "process.exit(1)"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  });
  mkdirSync(join(cwd, "test"), { recursive: true });
  writeFileSync(join(cwd, "test", "a.test.ts"), "export const t = 1;\n");
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "test/a.test.ts");
  stage(cwd, "src/a.ts");
  const result = await preCommit(cwd, { host: nodeHost() });
  expect(result.code).toBe(1);
});

test("when two test commands fail, the first one's output is the gate's report", async () => {
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "-e", "process.stdout.write(['explicit', 'test'].join(' ')); process.exit(1)"],
      testRelated: ["node", "-e", "process.stdout.write(['related', 'test'].join(' ')); process.exit(1)"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  });
  mkdirSync(join(cwd, "test"), { recursive: true });
  writeFileSync(join(cwd, "test", "a.test.ts"), "export const t = 1;\n");
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "test/a.test.ts");
  stage(cwd, "src/a.ts");
  const result = await preCommit(cwd, { host: nodeHost() });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("explicit test");
  expect(result.stderr).not.toContain("related test");
});

function typecheckListGates(typecheck: string[][]): GateSpec {
  return {
    typecheck,
    lint: ["node", "tools/fake.mjs", "lint"],
    lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
    test: ["node", "tools/fake.mjs", "test"],
    testRelated: ["node", "tools/fake.mjs", "testRelated"],
    knip: { enabled: false },
    jscpd: { enabled: false },
    archgate: { strict: false },
  };
}

test("preCommit runs every command in a typecheck list, reports each failing output, and passes when all succeed", async () => {
  const failing = fixture({
    branch: "ticket/demo-01",
    gates: typecheckListGates([
      ["node", "-e", "process.stdout.write(['TS2322', 'in core'].join(' ')); process.exit(2)"],
      ["node", "-e", "process.stdout.write(['TS2304', 'in app'].join(' ')); process.exit(1)"],
      ["node", "tools/fake.mjs", "typecheck", "web"],
    ]),
  });
  writeFileSync(join(failing.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(failing.cwd, "src/a.ts");
  const failed = await preCommit(failing.cwd, { host: nodeHost() });
  expect(failed.code).toBe(1);
  expect(failed.stderr).toContain("TS2322 in core");
  expect(failed.stderr).toContain("TS2304 in app");
  expect(failed.stderr).not.toContain("typecheck web");

  const passing = fixture({
    branch: "ticket/demo-01",
    gates: typecheckListGates([
      ["node", "tools/fake.mjs", "typecheck", "core"],
      ["node", "tools/fake.mjs", "typecheck", "app"],
    ]),
  });
  writeFileSync(join(passing.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(passing.cwd, "src/a.ts");
  expect((await preCommit(passing.cwd, { host: nodeHost() })).code).toBe(0);
});

test("preCommit exits 2 on a typecheck command whose output overflows maxBytes without hiding a later type error", async () => {
  const erroring = fixture({
    branch: "ticket/demo-01",
    gates: typecheckListGates([
      ["node", "-e", "process.stdout.write('x'.repeat(100000))"],
      ["node", "-e", "process.stdout.write(['TS2304', 'in app'].join(' ')); process.exit(1)"],
    ]),
  });
  writeFileSync(join(erroring.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(erroring.cwd, "src/a.ts");
  const errored = await preCommit(erroring.cwd, { host: nodeHost(), maxBytes: 64 });
  expect(errored.code).toBe(2);
  expect(errored.stderr).toContain("process.stdout.write('x'.repeat(100000)): spawn node ENOBUFS\n");
  expect(errored.stderr).toContain("TS2304 in app");
});

test("a failing typecheck does not hide a failing lint: both are reported and recorded", async () => {
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "-e", "process.stdout.write(['TS2322', 'in core'].join(' ')); process.exit(1)"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "-e", "process.stdout.write(['lint', 'finding'].join(' ')); process.exit(1)"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  const result = await preCommit(cwd, { host: nodeHost() });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("TS2322 in core");
  expect(result.stderr).toContain("lint finding");
  const failed = (receipt(cwd).results as { gate: string; status: string }[]).filter((r) => r.status === "fail");
  expect(failed.map((r) => r.gate)).toEqual(["G2 typecheck", "G10"]);
});

test("a typecheck list starts each command only after the one before it has exited", async () => {
  const marker = JSON.stringify(join(".git", "first-typecheck.done"));
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: [
        ["node", "-e", `setTimeout(() => require("node:fs").writeFileSync(${marker}, ""), 300)`],
        ["node", "-e", `process.exit(require("node:fs").existsSync(${marker}) ? 0 : 1)`],
      ],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  expect((await preCommit(cwd, { host: nodeHost() })).code).toBe(0);
});

test("a failing related-test command is still a gate failure", async () => {
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "-e", "process.exit(1)"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  });
  mkdirSync(join(cwd, "test"), { recursive: true });
  writeFileSync(join(cwd, "test", "a.test.ts"), "export const t = 1;\n");
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "test/a.test.ts");
  stage(cwd, "src/a.ts");
  const result = await preCommit(cwd, { host: nodeHost() });
  expect(result.code).toBe(1);
});

test("a protected field change is ignored on a spec branch", async () => {
  const { cwd } = fixture({ branch: "spec/demo" });
  writeFileSync(join(cwd, "tsconfig.json"), "{ invalid");
  git(cwd, "add", "tsconfig.json");
  git(cwd, "commit", "-qm", "corrupt tsconfig on spec");
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as Record<string, unknown>;
  pkg.packageManager = "pnpm@9.0.0";
  writeFileSync(join(cwd, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  stage(cwd, "package.json");
  const calls: string[] = [];
  expect((await preCommit(cwd, { host: nodeHost(calls) })).code).toBe(0);
  expect(calls.some((cmd) => cmd.startsWith("git ls-files") || cmd.startsWith("git ls-tree"))).toBe(false);
});

test("effective config discovery is skipped on a ticket branch with no staged entries", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "tsconfig.json"), "{ invalid");
  git(cwd, "add", "tsconfig.json");
  git(cwd, "commit", "-qm", "corrupt tsconfig");
  const calls: string[] = [];
  const result = await preCommit(cwd, { host: nodeHost(calls) });
  expect(result.code, result.stderr).toBe(0);
  expect(calls.some((cmd) => cmd.startsWith("git ls-files") || cmd.startsWith("git ls-tree"))).toBe(false);
});

test("an optional gate section omitted from the config does not crash the stage", async () => {
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: false,
      jscpd: false,
      archgate: false,
    },
  });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  const result = await preCommit(cwd, { host: nodeHost() });
  expect(result.code, result.stderr).toBe(0);
});

test("jscpd runs when enabled and omits --min-tokens when unconfigured", async () => {
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: true },
      archgate: { strict: false },
    },
  });
  const argvLog = join(cwd, "jscpd-argv.json");
  writeFileSync(
    join(cwd, "node_modules", ".bin", "jscpd"),
    `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(argvLog)}, JSON.stringify(process.argv.slice(2)));\nprocess.exit(0);\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  expect((await preCommit(cwd, { host: nodeHost() })).code).toBe(0);
  const results = receipt(cwd).results as { gate: string; status: string }[];
  expect(results.find((entry) => entry.gate === "G5")?.status).toBe("pass");
  const jscpdArgv = JSON.parse(readFileSync(argvLog, "utf8")) as string[];
  expect(jscpdArgv).toContain("--exit-code");
  expect(jscpdArgv).not.toContain("--min-tokens");
});

test("a tool error that is not a missing tool keeps its own reason", async () => {
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "-e", "process.stdout.write('x'.repeat(100000)); process.exit(0)"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  const result = await preCommit(cwd, { host: nodeHost(), env: toolEnvironment(cwd, process.env), maxBytes: 64 });
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("gate pre-commit: G2 typecheck failed: spawn node ENOBUFS\n");
});

test("a lone typecheck command whose tool is missing prints the gate's own line", async () => {
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["tsrs-absent-for-this-test", "--noEmit"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  const result = await preCommit(cwd, { host: nodeHost(), env: toolEnvironment(cwd, process.env) });
  expect(result.code).toBe(2);
  expect(result.stderr).toBe("gate pre-commit: G2 typecheck failed: missing tool: tsrs-absent-for-this-test\n");
});

test("a skipped check has no durationMs key in the receipt", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  const result = await preCommit(cwd, { host: nodeHost() });
  expect(result.code, result.stderr).toBe(0);
  const results = receipt(cwd).results as { gate: string; status: string; durationMs?: number }[];
  const skipped = results.find((entry) => entry.status === "n/a");
  expect(skipped).toBeDefined();
  expect(skipped).not.toHaveProperty("durationMs");
});

test("an unborn repository names the receipt for the missing head", async () => {
  const { cwd } = fixture({ unborn: true });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  const result = await preCommit(cwd, { host: nodeHost() });
  expect(result.code, result.stderr).toBe(0);
  expect(receipt(cwd)).not.toHaveProperty("headSha");
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  const names = readdirSync(directory).filter((name) => name.startsWith("gate.pre-commit-"));
  expect(names).toHaveLength(1);
  expect(names[0]).toContain("-unborn-");
});

test("a corrupt index is reported, not mapped", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, ".git", "index"), "not an index");
  const result = await preCommit(cwd, { host: nodeHost() });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("cannot read the index");
});

test("a receipt directory that cannot be written is a tool error", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  mkdirSync(directory, { recursive: true });
  chmodSync(directory, 0o555);
  try {
    const result = await preCommit(cwd, { host: nodeHost() });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("cannot write the receipt");
  } finally {
    chmodSync(directory, 0o755);
  }
});

test("a refusal whose receipt cannot be written is a tool error", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "lefthook.yml"), "min_version: 2.2.2\npre-commit: {}\n");
  stage(cwd, "lefthook.yml");
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  mkdirSync(directory, { recursive: true });
  chmodSync(directory, 0o555);
  try {
    const result = await preCommit(cwd, { host: nodeHost() });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("cannot write the receipt");
  } finally {
    chmodSync(directory, 0o755);
  }
});

function unresolvableReceiptDirHost(cwd: string): ExecHost {
  const git = (test: (args: string[]) => boolean) => (call: Call) => call.program === "git" && test(call.args);
  return responderHost(
    [
      [git((args) => args[1] === "--show-toplevel"), { stdout: `${cwd}\n` }],
      [git((args) => args[0] === "diff" && args[1] === "--cached"), { stdout: "M\0src/a.ts\0" }],
      [git((args) => args[0] === "symbolic-ref"), { stdout: "main\n" }],
      [git((args) => args[0] === "rev-parse" && args[1] === "HEAD"), { stdout: `${"a".repeat(40)}\n` }],
      [git((args) => args.includes("superman/receipts")), { status: 1 }],
      [git((args) => args.includes("MERGE_HEAD")), { status: 1 }],
      [(call) => call.program === "archgate" || call.program === "node", {}],
    ],
    cwd,
  ).host;
}

test("a receipt directory Git cannot resolve is a tool error", async () => {
  const { cwd } = fixture();
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  const result = await preCommit(cwd, { host: unresolvableReceiptDirHost(cwd) });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("cannot resolve the receipt directory");
});

test("tool output keeps its leading whitespace and trims only the end", async () => {
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "-e", "process.stdout.write('  out  ');process.exit(1)"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: false },
    },
  });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  const result = await preCommit(cwd, { host: nodeHost() });
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("\n  out\n");
});

const REAL_JSCPD_DUPLICATE_BLOCK = [
  "export function computeTotal(alpha: number, beta: number, gamma: number): number {",
  "  const first = alpha + beta;",
  "  const second = beta + gamma;",
  "  const combined = first * second + alpha - gamma;",
  "  return combined + first + second;",
  "}",
  "",
].join("\n");

function realJscpdFixture(minTokens: number): string {
  const realJscpd = join(process.cwd(), "node_modules", ".bin", "jscpd");
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: true, minTokens },
      archgate: { strict: false },
    },
  });
  writeFileSync(
    join(cwd, "node_modules", ".bin", "jscpd"),
    `#!/usr/bin/env node\nimport { execFileSync } from "node:child_process";\ntry {\n  execFileSync(${JSON.stringify(realJscpd)}, process.argv.slice(2), { stdio: "inherit" });\n} catch (e) {\n  process.exit(e.status ?? 1);\n}\n`,
    { mode: 0o755 },
  );
  writeFileSync(
    join(cwd, ".jscpd.json"),
    `${JSON.stringify({ minTokens: 50, minLines: 5, format: ["typescript"], reporters: ["console"] }, null, 2)}\n`,
  );
  git(cwd, "add", ".jscpd.json");
  git(cwd, "commit", "-qm", "jscpd config");
  return cwd;
}

test("preCommit real jscpd fails G5 with exit 1 on duplicate staged files under configured minTokens", async () => {
  const dupCwd = realJscpdFixture(20);
  writeFileSync(join(dupCwd, "src", "dupA.ts"), REAL_JSCPD_DUPLICATE_BLOCK);
  writeFileSync(join(dupCwd, "src", "dupB.ts"), REAL_JSCPD_DUPLICATE_BLOCK);
  stage(dupCwd, "src/dupA.ts");
  stage(dupCwd, "src/dupB.ts");
  const dupResult = await preCommit(dupCwd, { host: nodeHost() });
  expect(dupResult.code).toBe(1);
  const dupResults = receipt(dupCwd).results as { gate: string; status: string }[];
  expect(dupResults.find((entry) => entry.gate === "G5")?.status).toBe("fail");
});

test("preCommit real jscpd passes G5 when minTokens exceeds the duplicate block size", async () => {
  const highTokenCwd = realJscpdFixture(200);
  writeFileSync(join(highTokenCwd, "src", "dupA.ts"), REAL_JSCPD_DUPLICATE_BLOCK);
  writeFileSync(join(highTokenCwd, "src", "dupB.ts"), REAL_JSCPD_DUPLICATE_BLOCK);
  stage(highTokenCwd, "src/dupA.ts");
  stage(highTokenCwd, "src/dupB.ts");
  const highResult = await preCommit(highTokenCwd, { host: nodeHost() });
  expect(highResult.code, highResult.stderr).toBe(0);
  const highResults = receipt(highTokenCwd).results as { gate: string; status: string }[];
  expect(highResults.find((entry) => entry.gate === "G5")?.status).toBe("pass");
});

test("preCommit real jscpd passes G5 with exit 0 on a clean non-duplicate staged file", async () => {
  const cleanCwd = realJscpdFixture(20);
  writeFileSync(join(cleanCwd, "src", "unique.ts"), REAL_JSCPD_DUPLICATE_BLOCK);
  stage(cleanCwd, "src/unique.ts");
  const cleanResult = await preCommit(cleanCwd, { host: nodeHost() });
  expect(cleanResult.code, cleanResult.stderr).toBe(0);
  const cleanResults = receipt(cleanCwd).results as { gate: string; status: string }[];
  expect(cleanResults.find((entry) => entry.gate === "G5")?.status).toBe("pass");
});

test("preCommit honors ARCHGATE_BIN, passes ARCHGATE_TELEMETRY=0, and refuses npm archgate shims", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");

  const toolDir = mkdtempSync(join(tmpdir(), "superman-precommit-archgate-"));
  directories.push(toolDir);
  const logFile = join(toolDir, "archgate-call.json");
  const customArchgate = join(toolDir, "custom-archgate");
  writeFileSync(
    customArchgate,
    `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(logFile)}, JSON.stringify({ argv: process.argv.slice(2), telemetry: process.env.ARCHGATE_TELEMETRY }));\nprocess.exit(0);\n`,
    { mode: 0o755 },
  );

  const customRes = await preCommit(cwd, {
    host: nodeHost(),
    env: { ...process.env, ARCHGATE_BIN: `  ${customArchgate}  `, ARCHGATE_TELEMETRY: "1" },
  });
  expect(customRes.code, customRes.stderr).toBe(0);
  expect(existsSync(logFile)).toBe(true);
  expect(JSON.parse(readFileSync(logFile, "utf8"))).toEqual({
    argv: ["check", "--staged"],
    telemetry: "0",
  });

  const strictFixture = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: false },
      archgate: { strict: true },
    },
  });
  writeFileSync(join(strictFixture.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(strictFixture.cwd, "src/a.ts");
  const strictLog = join(toolDir, "strict-call.json");
  const strictArchgate = join(toolDir, "strict-archgate");
  writeFileSync(
    strictArchgate,
    `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(strictLog)}, JSON.stringify({ argv: process.argv.slice(2), telemetry: process.env.ARCHGATE_TELEMETRY }));\nprocess.exit(0);\n`,
    { mode: 0o755 },
  );
  const prevArchgateBin = process.env.ARCHGATE_BIN;
  process.env.ARCHGATE_BIN = strictArchgate;
  try {
    const inheritedRes = await preCommit(strictFixture.cwd, { host: nodeHost() });
    expect(inheritedRes.code, inheritedRes.stderr).toBe(0);
    expect(existsSync(strictLog)).toBe(true);
    expect(JSON.parse(readFileSync(strictLog, "utf8"))).toEqual({
      argv: ["check", "--staged", "--strict"],
      telemetry: "0",
    });
  } finally {
    if (prevArchgateBin === undefined) delete process.env.ARCHGATE_BIN;
    else process.env.ARCHGATE_BIN = prevArchgateBin;
  }

  const shimMarker = join(toolDir, "shim-ran.txt");
  const cjsShim = join(toolDir, "archgate", "shims", "npm", "archgate.cjs");
  mkdirSync(join(toolDir, "archgate", "shims", "npm"), { recursive: true });
  writeFileSync(
    cjsShim,
    `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(shimMarker)}, "ran");\n`,
    { mode: 0o755 },
  );
  const cjsLink = join(toolDir, "brew-archgate");
  symlinkSync(cjsShim, cjsLink);

  const shimClockBase = Date.parse("2099-01-01T00:00:00.000Z");
  let shimTicks = 0;
  const shimRes = await preCommit(cwd, {
    host: nodeHost(),
    env: { ...process.env, ARCHGATE_BIN: cjsLink },
    now: () => new Date(shimClockBase + (shimTicks++ === 0 ? 0 : 25)),
  });
  expect(shimRes.code).toBe(2);
  expect(shimRes.stderr).toContain(
    `archgate resolves to npm shim ${realpathSync(cjsShim)}; set ARCHGATE_BIN to the native binary (for example ~/.archgate/bin/archgate)`,
  );
  expect(existsSync(shimMarker)).toBe(false);
  const g1 = (
    receipt(cwd).results as { gate: string; status: string; kind?: string; reason?: string; durationMs?: number }[]
  ).find((entry) => entry.gate === "G1");
  expect(g1).toMatchObject({
    gate: "G1",
    status: "fail",
    kind: "failed-command",
    durationMs: 25,
  });

  const pnpmShim = join(toolDir, "pnpm-archgate");
  writeFileSync(
    pnpmShim,
    "#!/bin/sh\n# cmd-shim-target=../.pnpm/archgate@0.63.0/node_modules/archgate/shims/npm/archgate.cjs\nexit 0\n",
    { mode: 0o755 },
  );
  const pnpmShimRes = await preCommit(cwd, {
    host: nodeHost(),
    env: { ...process.env, ARCHGATE_BIN: pnpmShim },
  });
  expect(pnpmShimRes.code).toBe(2);
  expect(pnpmShimRes.stderr).toContain(realpathSync(pnpmShim));

  const relShimFixture = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(relShimFixture.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(relShimFixture.cwd, "src/a.ts");
  const localPnpmShim = join(relShimFixture.cwd, "node_modules", ".bin", "archgate");
  writeFileSync(
    localPnpmShim,
    "#!/bin/sh\n# cmd-shim-target=../.pnpm/archgate@0.63.0/node_modules/archgate/shims/npm/archgate.cjs\nexit 0\n",
    { mode: 0o755 },
  );
  const callerNativeDir = join(toolDir, "caller-native");
  mkdirSync(callerNativeDir, { recursive: true });
  writeFileSync(join(callerNativeDir, "archgate"), "#!/usr/bin/env node\nprocess.exit(0);\n", { mode: 0o755 });
  const bareLocalRes = await preCommit(relShimFixture.cwd, {
    host: nodeHost(),
    env: { ...process.env, PATH: `${callerNativeDir}:${process.env.PATH ?? ""}`, ARCHGATE_BIN: "archgate" },
  });
  expect(bareLocalRes.code).toBe(2);
  expect(bareLocalRes.stderr).toContain(realpathSync(localPnpmShim));

  const relShimRes = await preCommit(relShimFixture.cwd, {
    host: nodeHost(),
    env: { ...process.env, ARCHGATE_BIN: "./node_modules/.bin/archgate" },
  });
  expect(relShimRes.code).toBe(2);
  expect(relShimRes.stderr).toContain(realpathSync(localPnpmShim));
});

test("preCommit succeeds when gates.mutation.enabled is true with only N/A engine entries and refuses empty engines", async () => {
  const baseGates: GateSpec = {
    typecheck: ["node", "tools/fake.mjs", "typecheck"],
    lint: ["node", "tools/fake.mjs", "lint"],
    lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
    test: ["node", "tools/fake.mjs", "test"],
    testRelated: ["node", "tools/fake.mjs", "testRelated"],
    knip: { enabled: false },
    jscpd: { enabled: false },
    archgate: { strict: false },
  };
  const naOnly = fixture({
    branch: "ticket/demo-01",
    gates: {
      ...baseGates,
      mutation: {
        enabled: true,
        engines: [{ language: "ts", status: "n/a", reason: "Deno-only repo without an active TS mutation engine" }],
      },
    },
  });
  writeFileSync(join(naOnly.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(naOnly.cwd, "src/a.ts");
  const okRes = await preCommit(naOnly.cwd, { host: nodeHost() });
  expect(okRes.code).toBe(0);
  expect(okRes.stderr).toBe("");

  const emptyEngines = fixture({
    branch: "ticket/demo-01",
    gates: {
      ...baseGates,
      mutation: { enabled: true, engines: [] },
    },
  });
  writeFileSync(join(emptyEngines.cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(emptyEngines.cwd, "src/a.ts");
  const emptyRes = await preCommit(emptyEngines.cwd, { host: nodeHost() });
  expect(emptyRes.code).toBe(2);
  expect(emptyRes.stderr).toContain("/gates/mutation/engines");
});
