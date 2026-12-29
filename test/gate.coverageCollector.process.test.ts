import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, symlinkSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { beforeAll, describe, expect, test, vi } from "vitest";
import {
  type CoverageDocument,
  coverageDocument,
  denoScope,
  expectedInputsHash,
  LASTING_EXCLUSIONS,
  linkInstalledPackages,
  ownedDirectory,
  RETIRING_EXCLUSIONS,
  readJsonFile,
  reportDirectories,
  writeTree,
} from "./support/coverageFixture.ts";
import { git, initRepo } from "./support/git.ts";

vi.setConfig({ testTimeout: 360_000, hookTimeout: 360_000 });

const REPOSITORY = resolve(import.meta.dirname, "..");
const DENO = process.env.SUPERMAN_DENO_BIN || "deno";
const LAUNCH = [
  "run",
  "--no-prompt",
  "--no-config",
  "--no-lock",
  "--no-npm",
  "--no-remote",
  "--allow-read",
  "--allow-write",
  "--allow-env",
  "--allow-run",
];

const MEMBER_TYPES = Array.from(
  { length: 20 },
  (_, index) => `export type Shape${index} = { readonly id${index}: string; readonly count${index}?: number };\n`,
).join("");

const MEMBER = `${MEMBER_TYPES}
export function classify(input: number): "negative" | "positive" {
  if (input < 0) return "negative";
  return "positive";
}
console.log(classify(-1), classify(1));
`;

const MEMBER_TEST = `import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
test("runs the member", () => {
  const argv = ["run", "--no-config", "--no-lock", "lib/member.ts"];
  const result = spawnSync(process.env.SUPERMAN_DENO_BIN ?? "", argv, { encoding: "utf8" });
  assert.equal(result.stdout, "negative positive\\n", result.stderr);
});
`;

const TOOL_TEST = `import assert from "node:assert/strict";
import { test } from "node:test";
import { decide } from "./tool.ts";
test("decides", () => {
  assert.equal(decide(true), "allow");
  assert.equal(decide(false), "deny");
});
`;

const PRODUCT_TEST = `import { expect, test } from "vitest";
import { clamp } from "../src/calc.ts";
test("clamps", () => {
  expect([clamp(-1), clamp(5), clamp(20)]).toEqual([0, 5, 10]);
});
`;

const COVERAGE_OFF = `const off = {
  name: "coverage-off",
  configureVitest({ vitest }) {
    vitest.config.coverage.enabled = false;
  },
};
export default { plugins: [off], test: { include: ["test/**/*.test.ts"] } };
`;

const NODE_AND_PRODUCT: Record<string, string> = {
  ".gitignore": ".superman-ci/\nnode_modules\n",
  ".superman/ci/tool.ts": `export function decide(flag: boolean): string {\n  return flag ? "allow" : "deny";\n}\n`,
  ".superman/ci/tool.test.ts": TOOL_TEST,
  "src/calc.ts":
    "export function clamp(value: number): number {\n  if (value < 0) return 0;\n  return value > 10 ? 10 : value;\n}\n",
  "test/calc.test.ts": PRODUCT_TEST,
  "vitest.config.ts": `export default { test: { include: ["test/**/*.test.ts"] } };\n`,
};

const EVERY_INVENTORY: Record<string, string> = {
  ...NODE_AND_PRODUCT,
  "lib/member.ts": MEMBER,
  "lib/tests/member.test.ts": MEMBER_TEST,
};

const UNLOADED = "export function neverCalled(flag: boolean): number {\n  return flag ? 1 : 2;\n}\n";

function counts(covered: number, total: number, pct = 100) {
  return { total, covered, skipped: 0, pct };
}

function fullyCovered(lines: number, statements: number, functions: number, branches: number) {
  return {
    lines: counts(lines, lines),
    statements: counts(statements, statements),
    functions: counts(functions, functions),
    branches: counts(branches, branches),
  };
}

const NO_TRUTHINESS = { total: 0, covered: 0, skipped: 0, pct: "Unknown" };

function checkout(files: Record<string, string>, policy: CoverageDocument = {}): string {
  const root = initRepo("checkout-", { parent: ownedDirectory("superman-coverage-process-") });
  const { tools } = readJsonFile(join(REPOSITORY, ".superman/ci/bootstrap.json"));
  writeTree(root, {
    "package.json": readFileSync(join(REPOSITORY, "package.json"), "utf8"),
    ".superman/ci/bootstrap.json": JSON.stringify({ tools, test: { files: ["test/**/*.test.ts"] } }),
    ".superman/ci/coverage.json": JSON.stringify(coverageDocument(policy)),
    ...files,
  });
  linkInstalledPackages(REPOSITORY, root);
  git(root, "add", "--all");
  git(root, "commit", "--quiet", "--message", "initial");
  return root;
}

describe("gate coverage as a process", { timeout: 360_000 }, () => {
  let home = "";
  let denoVersion = "";

  beforeAll(() => {
    home = ownedDirectory("superman-coverage-home-");
    mkdirSync(join(home, "tmp"));
    const { deno } = readJsonFile(join(REPOSITORY, ".superman/ci/tool-assets.json"));
    denoVersion = (deno as { version: string }).version;
    const probe = spawnSync(DENO, ["--version"], { encoding: "utf8" });
    if (!probe.stdout?.startsWith(`deno ${denoVersion} `)) throw new Error(`${DENO} is not Deno ${denoVersion}`);
  });

  function runCoverage(root: string, env: Record<string, string> = {}) {
    const result = spawnSync(DENO, [...LAUNCH, join(REPOSITORY, "src/main.ts"), "gate", "coverage", "--mode", "full"], {
      cwd: root,
      encoding: "utf8",
      timeout: 170_000,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TMPDIR: join(home, "tmp"),
        DENO_DIR: join(home, "deno"),
        DENO_NO_UPDATE_CHECK: "1",
        NO_COLOR: "1",
        SUPERMAN_DENO_BIN: DENO,
        ...env,
      },
    });
    const [directory = ""] = existsSync(join(root, ".superman-ci")) ? reportDirectories(root) : [];
    const path = join(directory, "coverage-receipt.json");
    const receipt = directory && existsSync(path) ? readJsonFile(path) : undefined;
    const code = (result.error as NodeJS.ErrnoException | undefined)?.code ?? null;
    const ending = `gate coverage ended (status=${result.status}, signal=${result.signal}, error.code=${code})`;
    return { status: result.status, output: `${result.stdout}${result.stderr}${ending}`, directory, receipt };
  }

  test("measures three inventories with real tools and writes the committed receipt", () => {
    const hook = ".superman/hooks/pre-commit";
    const files = { ...EVERY_INVENTORY, [hook]: readFileSync(join(REPOSITORY, hook), "utf8") };
    const exclude = [...LASTING_EXCLUSIONS, ...RETIRING_EXCLUSIONS];
    const root = checkout(files, { deno: denoScope(), exclude });
    const { status, output, directory, receipt } = runCoverage(root);
    expect(status, output).toBe(0);
    const tracked = git(root, "ls-files", "-z").split("\0").filter(Boolean);
    const revision = git(root, "rev-parse", "HEAD");
    const { tools } = readJsonFile(join(root, ".superman/ci/bootstrap.json")) as { tools: Record<string, string> };
    expect(receipt).toEqual({
      schema: "superman.coverage/1",
      mergeAuthority: "none",
      requestedMode: "full",
      execution: "full",
      cachedFiles: 0,
      fallbackReason: null,
      evaluatedSha: revision,
      platform: `${process.platform}-${process.arch}`,
      minimum: { lines: 90, statements: 90, branches: 90, functions: 90 },
      target: 100,
      testConcurrency: 2,
      inputsHash: expectedInputsHash(root, revision, tracked),
      sources: [".superman/ci/tool.ts", "lib/member.ts", "src/calc.ts"],
      collector: {
        file: expect.stringMatching(/src\/gates\/coverage\/collector\.ts$/u),
        sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
      },
      tools: {
        node: expect.stringMatching(new RegExp(`^v${tools.node}(?:\\.\\d+)*$`, "u")),
        deno: denoVersion,
        c8: tools.c8,
        vitest: tools.vitest,
        coverageV8: tools.coverageV8,
        conversion: "ast-v8-to-istanbul (locked, Node conversion host)",
      },
      inventories: {
        deno: { files: 1, total: { ...fullyCovered(3, 4, 1, 2), branchesTrue: NO_TRUTHINESS } },
        product: { files: 1, total: { ...fullyCovered(2, 3, 1, 4), branchesTrue: NO_TRUTHINESS } },
        node: { files: 1, total: { ...fullyCovered(1, 1, 1, 2), branchesTrue: NO_TRUTHINESS } },
      },
      candidateMeasurement: null,
      denoMeasurement: null,
      total: { ...fullyCovered(6, 8, 3, 8), branchesTrue: counts(0, 0) },
      carriedObligations: [],
      verdict: "pass",
    });
    const reports = ["coverage-final.json", "coverage-summary.json", "lcov.info"];
    expect(readdirSync(directory).sort()).toEqual(
      [...reports, "coverage-receipt.json", "deno", "node", "product"].sort(),
    );
    for (const name of ["deno", "node", "product"]) {
      expect(readdirSync(join(directory, name)).sort()).toEqual(reports);
    }
    expect(readdirSync(join(home, "tmp")).filter((name) => name.startsWith("superman-coverage-"))).toEqual([]);
  });

  test("cannot measure an inventory that holds only types", () => {
    const files = { ...NODE_AND_PRODUCT, "src/calc.ts": "export type Shape = { readonly id: string };\n" };
    const typeTest = `import { expect, test } from "vitest";\ntest("passes", () => { expect(1).toBe(1); });\n`;
    const { status, output, receipt } = runCoverage(checkout({ ...files, "test/calc.test.ts": typeTest }));
    expect(status, output).toBe(2);
    expect(output).toContain(
      "Coverage report refused: coverage (product): non-empty inventory cannot report 0 lines and 0 statements\n",
    );
    expect(receipt).toBeUndefined();
  });

  test("counts the unloaded file of every inventory as uncovered and names each inventory below its floor", () => {
    const files = {
      ...EVERY_INVENTORY,
      "lib/unloaded.ts": `${MEMBER_TYPES}${UNLOADED}`,
      "src/unloaded.ts": UNLOADED,
      ".superman/ci/unloaded.ts": UNLOADED,
    };
    const root = checkout(files, { deno: denoScope({ members: ["lib/member.ts", "lib/unloaded.ts"] }) });
    const { status, output, directory, receipt } = runCoverage(root);
    expect(status, output).toBe(1);
    expect(receipt).toMatchObject({ verdict: "fail", carriedObligations: [] });
    for (const [name, file] of [
      ["deno", "lib/unloaded.ts"],
      ["product", "src/unloaded.ts"],
      ["node", ".superman/ci/unloaded.ts"],
    ] as const) {
      expect(output).toMatch(new RegExp(`^Coverage below the declared floor: .*\\(${name}\\)`, "mu"));
      const summary = readJsonFile(join(directory, name, "coverage-summary.json"));
      expect(summary[join(realpathSync(root), file)], file).toMatchObject({
        functions: counts(0, 1, 0),
        branches: counts(0, 2, 0),
      });
    }
  });

  function longList(directory: string, extension: string): Record<string, string> {
    const folder = [directory, "a".repeat(200), "b".repeat(200)].join("/");
    const types = "export type Listed = string;\n";
    return Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`${folder}/${index}${extension}`, types]));
  }

  test.each([
    ["tracked", longList("docs", ".md")],
    ["product", longList("src", ".ts")],
  ])("measures a checkout whose list of %s files exceeds three pipe buffers", (_label, files) => {
    expect(Object.keys(files).join("").length).toBeGreaterThan(3 * 64 * 1024);
    const { status, output, receipt } = runCoverage(checkout({ ...NODE_AND_PRODUCT, ...files }));
    expect(status, output).toBe(0);
    expect(receipt?.verdict).toBe("pass");
  });

  test("measures a checkout whose policy declares no deno inventory", () => {
    const { status, output, receipt } = runCoverage(checkout(NODE_AND_PRODUCT));
    expect(status, output).toBe(0);
    expect(receipt).toMatchObject({ verdict: "pass", sources: [".superman/ci/tool.ts", "src/calc.ts"] });
    expect(Object.keys(receipt?.inventories as object)).toEqual(["product", "node"]);
  });

  const failing = `import { test } from "node:test";\ntest("fails", () => { throw new Error("listed boom"); });\n`;
  const truncated = `import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import "./tool.ts";
test("truncates a profile", () => {
  writeFileSync(join(process.env.NODE_V8_COVERAGE ?? "", "truncated.json"), '{"result": [');
});
`;

  test.each<[string, Record<string, string>, CoverageDocument, 1 | 2, string]>([
    [
      "one of the listed tests fails",
      { ...NODE_AND_PRODUCT, ".superman/ci/second.test.ts": failing },
      {},
      1,
      "Coverage node process tests failed (status=1, signal=null, error.code=null)",
    ],
    [
      "a product test fails",
      { ...NODE_AND_PRODUCT, "test/calc.test.ts": PRODUCT_TEST.replace("[0, 5, 10]", "[1, 5, 10]") },
      {},
      1,
      "Coverage product tests failed (status=1, signal=null, error.code=null)",
    ],
    [
      "a Vitest plugin of the checkout switches the coverage off",
      { ...NODE_AND_PRODUCT, "vitest.config.ts": COVERAGE_OFF },
      {},
      1,
      "Error: Missing Vitest coverage",
    ],
    [
      "the Vitest configuration cannot load",
      { ...NODE_AND_PRODUCT, "vitest.config.ts": `throw new Error("corrupt configuration");\n` },
      {},
      1,
      "Coverage product tests failed (status=1, signal=null, error.code=null)",
    ],
    [
      "a suite leaves a truncated profile",
      { ...NODE_AND_PRODUCT, ".superman/ci/second.test.ts": truncated },
      {},
      2,
      "Coverage conversion failed (status=1, signal=null, error.code=null)",
    ],
    [
      "a deno member imports a missing file",
      { ...EVERY_INVENTORY, "lib/member.ts": `import "./absent.ts";\n` },
      { deno: denoScope() },
      2,
      "Coverage deno emit failed (status=1, signal=null, error.code=null)",
    ],
  ])("ends without a receipt when %s", (_label, files, policy, expected, message) => {
    const { status, output, receipt } = runCoverage(checkout(files, policy));
    expect(status, output).toBe(expected);
    expect(output).toContain(`${message}\n`);
    expect(output).toMatch(/^Coverage .* failed \(status=1, signal=null, error\.code=null\)$/mu);
    expect(receipt).toBeUndefined();
  });

  test.each([
    ["a signal that kills the suite", "kill -9 $$", "status=null, signal=SIGKILL, error.code=null"],
    ["a runner that disappears", '/bin/rm -f "$0"', "status=null, signal=null, error.code=ENOENT"],
  ])("reports %s as a tool failure", (_label, action, fields) => {
    const tools = ownedDirectory("superman-coverage-shim-");
    const locate = (name: string) =>
      (process.env.PATH ?? "")
        .split(delimiter)
        .map((directory) => join(directory, name))
        .find((candidate) => existsSync(candidate)) as string;
    const node = JSON.stringify(realpathSync(locate("node")));
    const disappears = action.startsWith("/bin/rm");
    const script = disappears
      ? `#!/bin/sh\n${action}\nexec ${node} "$@"\n`
      : `#!/bin/sh\n[ "$1" = "--version" ] && exec ${node} "$@"\n${action}\n`;
    writeTree(tools, { node: script });
    chmodSync(join(tools, "node"), 0o755);
    symlinkSync(realpathSync(locate("git")), join(tools, "git"));
    const { status, output, receipt } = runCoverage(checkout(NODE_AND_PRODUCT), { PATH: tools });
    expect(status, output).toBe(2);
    expect(output).toContain(`Coverage node process tests failed (${fields})\n`);
    expect(receipt).toBeUndefined();
  });
});
