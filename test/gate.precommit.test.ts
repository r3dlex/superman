import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";

import type { ExecHost } from "../src/exec.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { type Call, nodeHost, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

type GateSpec = {
  typecheck?: string[];
  lint?: string[];
  lintStaged?: string[];
  test?: string[];
  testRelated?: string[];
  knip?: { enabled: boolean } | false;
  jscpd?: { enabled: boolean; minTokens?: number } | false;
  archgate?: { strict: boolean } | false;
};

function fixture(options: { branch?: string; gates?: GateSpec; branches?: boolean; empty?: boolean } = {}): {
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
    identity: { approvers: ["br4vesirrobin"], agent: { mode: "machine-user", login: "r3dlex-bot" } },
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
  // An unborn repository still holds the index, so the head is undefined.
  if (!options.empty) git(directory, "commit", "-qm", "init");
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

/**
 * A ceiling for a recorded duration, not a speed target. It only catches a
 * duration computed with the wrong arithmetic (e.g. `Date.now() + started`,
 * an epoch-sized number). It is NOT evidence for ticket 04's AC 21 (the
 * pre-commit p50 <= 10 s over 10 runs on the superman repo): that is the
 * 10-run measurement reported in the PR body, never a timed test here.
 */
const DURATION_CEILING_MS = 100_000;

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

test("a passing gate reports ok and records a plausible duration (a ceiling, not AC 21)", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  const result = await preCommit(cwd, { host: nodeHost() });
  expect(result.code, result.stderr).toBe(0);
  expect(result.stdout).toContain("gate pre-commit: ok");
  const entry = receipt(cwd);
  expect(entry.durationMs as number).toBeGreaterThanOrEqual(0);
  expect(entry.durationMs as number).toBeLessThan(DURATION_CEILING_MS);
  expect(entry.headSha).toBe(git(cwd, "rev-parse", "HEAD"));
  const checks = entry.results as { gate: string; durationMs?: number }[];
  const archgate = checks.find((check) => check.gate === "G1");
  expect(archgate?.durationMs as number).toBeLessThan(DURATION_CEILING_MS);
  const directory = join(cwd, git(cwd, "rev-parse", "--git-path", "superman/receipts"));
  const names = readdirSync(directory).filter((name) => name.startsWith("gate.pre-commit-"));
  expect(names).toHaveLength(1);
  expect(names[0]).toMatch(/^gate\.pre-commit-[0-9a-f]{40}-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.json$/);
});

test("a refusal receipt records a plausible duration (a ceiling, not AC 21)", async () => {
  const { cwd } = fixture({ branch: "ticket/demo-01" });
  writeFileSync(join(cwd, "lefthook.yml"), "min_version: 2.2.2\npre-commit: {}\n");
  stage(cwd, "lefthook.yml");
  expect((await preCommit(cwd, { host: nodeHost() })).code).toBe(1);
  expect(receipt(cwd).durationMs as number).toBeLessThan(DURATION_CEILING_MS);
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
  const pkg = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8")) as Record<string, unknown>;
  pkg.packageManager = "pnpm@9.0.0";
  writeFileSync(join(cwd, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
  stage(cwd, "package.json");
  expect((await preCommit(cwd, { host: nodeHost() })).code).toBe(0);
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

test("jscpd runs when enabled and source files are staged", async () => {
  const { cwd } = fixture({
    branch: "ticket/demo-01",
    gates: {
      typecheck: ["node", "tools/fake.mjs", "typecheck"],
      lint: ["node", "tools/fake.mjs", "lint"],
      lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
      test: ["node", "tools/fake.mjs", "test"],
      testRelated: ["node", "tools/fake.mjs", "testRelated"],
      knip: { enabled: false },
      jscpd: { enabled: true, minTokens: 50 },
      archgate: { strict: false },
    },
  });
  writeFileSync(join(cwd, "node_modules", ".bin", "jscpd"), "#!/usr/bin/env node\nprocess.exit(0);\n", {
    mode: 0o755,
  });
  writeFileSync(join(cwd, "src", "a.ts"), "export const a = 2;\n");
  stage(cwd, "src/a.ts");
  expect((await preCommit(cwd, { host: nodeHost() })).code).toBe(0);
  const results = receipt(cwd).results as { gate: string; status: string }[];
  expect(results.find((entry) => entry.gate === "G5")?.status).toBe("pass");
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
  const result = await preCommit(cwd, { host: nodeHost(), maxBytes: 64 });
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("ENOBUFS");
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
  const { cwd } = fixture({ empty: true });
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

/** A host whose Git cannot resolve the receipt directory; the checks pass. */
function receiptlessHost(cwd: string): ExecHost {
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
  const result = await preCommit(cwd, { host: receiptlessHost(cwd) });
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
