// Process suite for the operational Deno coverage collector (`.superman/deno-bootstrap/coverage.ts`).
//
// Every test executes the repository's real `coverage.ts` under the pinned Deno
// runtime against an isolated `mkdtempSync` repository, forwarding
// `DENO_COVERAGE_DIR` so the collector itself is measured under real execution.
import assert from "node:assert/strict";
import {
  copyFileSync,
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
import { dirname, join, relative, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureEnvironment, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const denoRoot = join(repository, ".superman/deno-bootstrap");
const collectorPath = realpathSync(join(denoRoot, "coverage.ts"));
const rawFixturePath = realpathSync(join(repository, ".superman/ci/raw-fixture.ts"));
const isolated = fixtureEnvironment();

function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

function denoProfile(): string[] {
  return [...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS];
}

function createCollectorRepo(
  t: TestContext,
  options: {
    members?: Record<string, string>;
    testBody?: string;
    extraFiles?: Record<string, string>;
    minimum?: number;
  } = {},
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-cov-collector-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file: string, content: string, mode?: number) => {
    const full = join(root, file);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, mode !== undefined ? { mode } : undefined);
  };
  const members = options.members ?? {
    "lib/measured.ts":
      "export function measured(value: number): number {\n  return value > 0 ? value : -value;\n}\nconsole.log(measured(1), measured(-1));\n",
  };
  for (const [file, content] of Object.entries(members)) write(file, content);
  const memberFiles = Object.keys(members).sort();
  const defaultRunner = `
  const deno = process.env.SUPERMAN_DENO_BIN;
  assert.ok(deno, "SUPERMAN_DENO_BIN required");
  const libDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const res = runOwned(deno, ["run", ...${JSON.stringify(denoProfile())}, join(libDir, ${JSON.stringify(relative("lib", memberFiles[0]))})], {
    cwd: libDir,
    env: { ...process.env },
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  assert.equal(res.status, 0, res.stderr);
`;
  write(
    "lib/tests/measured.test.ts",
    `import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runOwned } from ${JSON.stringify(`file://${rawFixturePath}`)};
test("measures deno fixture member", async () => {
${options.testBody ?? defaultRunner}
});
`,
  );
  mkdirSync(join(root, ".superman/ci"), { recursive: true });
  copyFileSync(join(repository, ".superman/ci/bootstrap.json"), join(root, ".superman/ci/bootstrap.json"));
  copyFileSync(join(repository, "package.json"), join(root, "package.json"));
  symlinkSync(join(repository, "node_modules"), join(root, "node_modules"), "dir");
  write(".gitignore", ".superman-ci/\nnode_modules\n");
  const policy = JSON.parse(readFileSync(join(repository, ".superman/ci/coverage.json"), "utf8")) as Record<
    string,
    unknown
  >;
  if (options.minimum !== undefined) {
    policy.minimum = {
      lines: options.minimum,
      statements: options.minimum,
      branches: options.minimum,
      functions: options.minimum,
    };
  }
  policy.deno = {
    root: "lib",
    patterns: ["lib/**/*.ts"],
    members: memberFiles,
    collector: relative(root, collectorPath),
    receipt: ".superman-ci/coverage-deno-*/coverage-receipt.json",
  };
  write(".superman/ci/coverage.json", JSON.stringify(policy));
  for (const [file, content] of Object.entries(options.extraFiles ?? {})) write(file, content);

  const git = (...args: string[]) => {
    const res = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 60_000,
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Deno Coverage Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("add", "--all");
  git("commit", "--quiet", "-m", "initial");

  const run = (args: string[] = [], extraEnv: Record<string, string | undefined> = {}) => {
    const beforeDirs = new Set(
      existsSync(join(root, ".superman-ci"))
        ? readdirSync(join(root, ".superman-ci")).filter((name) => name.startsWith("coverage-deno-"))
        : [],
    );
    const res = runOwned(explicitDeno(), ["run", ...denoProfile(), collectorPath, ...args], {
      cwd: root,
      env: {
        ...isolated,
        SUPERMAN_DENO_BIN: explicitDeno(),
        NODE_TEST_CONTEXT: undefined,
        ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
        ...extraEnv,
      },
      encoding: "utf8",
      shell: false,
      timeout: 120_000,
    });
    assert.ifError(res.error);
    const afterDirs = existsSync(join(root, ".superman-ci"))
      ? readdirSync(join(root, ".superman-ci")).filter((name) => name.startsWith("coverage-deno-"))
      : [];
    const created = afterDirs.find((name) => !beforeDirs.has(name));
    const reportDir = created ? join(root, ".superman-ci", created) : undefined;
    const receiptPath = reportDir ? join(reportDir, "coverage-receipt.json") : undefined;
    const summaryPath = reportDir ? join(reportDir, "deno", "coverage-summary.json") : undefined;
    return {
      status: res.status,
      output: `${res.stdout}${res.stderr}`,
      reportDir,
      receipt:
        receiptPath && existsSync(receiptPath)
          ? (JSON.parse(readFileSync(receiptPath, "utf8")) as Record<string, unknown>)
          : undefined,
      summary:
        summaryPath && existsSync(summaryPath)
          ? (JSON.parse(readFileSync(summaryPath, "utf8")) as Record<
              string,
              Record<string, { covered: number; total: number; pct: number }>
            >)
          : undefined,
    };
  };

  return { root, write, git, run };
}

test("type-heavy Deno module with executable code at the bottom reaches 100% across all four metrics via verified SWC source-map binding", (t) => {
  // Large type-only prefix causes stripTypeScriptTypes to keep hundreds of lines of
  // blank whitespace while Deno's SWC emit compacts them out, creating >30% byte-offset drift.
  const typePrefix = Array.from(
    { length: 40 },
    (_, i) =>
      `export type RecordShape${i}<T extends Record<string, unknown>> = {\n  readonly id${i}: string;\n  readonly payload${i}: ReadonlyArray<T>;\n  readonly meta${i}?: { readonly count: number; readonly label: string };\n};\n`,
  ).join("\n");
  const bottomCode = `
export function classify(input: number, flag: boolean): "high" | "low" | "neg" {
  if (input < 0) return "neg";
  return flag ? "high" : "low";
}

export function summarize(values: readonly number[]): number {
  let total = 0;
  for (const v of values) {
    total += v > 0 ? v : 0;
  }
  return total;
}

console.log(classify(-1, false), classify(1, true), classify(1, false), summarize([2, -3, 5]));
`;
  const repo = createCollectorRepo(t, {
    members: { "lib/type-heavy.ts": `${typePrefix}\n${bottomCode}` },
    minimum: 100,
  });
  const result = repo.run();
  assert.equal(result.status, 0, result.output);
  assert.equal(result.receipt?.verdict, "pass");
  assert.deepEqual(result.receipt?.carriedObligations, []);
  const total = result.summary?.total;
  assert.ok(total, "missing coverage summary");
  for (const metric of ["lines", "statements", "branches", "functions"] as const) {
    assert.ok(total[metric].total > 0, `${metric} denominator must be non-empty`);
    assert.equal(
      total[metric].pct,
      100,
      `${metric} expected 100%, got ${total[metric].covered}/${total[metric].total}`,
    );
  }
});

test("unloaded type-heavy Deno module contributes exact uncovered denominators via verified SWC emit", (t) => {
  const typePrefix = Array.from(
    { length: 20 },
    (_, i) => `export interface UnloadedShape${i} { readonly field${i}: string; readonly extra${i}: number; }\n`,
  ).join("");
  const repo = createCollectorRepo(t, {
    members: {
      "lib/measured.ts":
        "export function measured(value: number): number {\n  return value > 0 ? value : -value;\n}\nconsole.log(measured(1), measured(-1));\n",
      "lib/unloaded.ts": `${typePrefix}\nexport function neverCalled(flag: boolean): number {\n  return flag ? 1 : 2;\n}\n`,
    },
  });
  const result = repo.run();
  assert.equal(result.status, 1, result.output);
  assert.equal(result.receipt?.verdict, "fail");
  assert.match(result.output, /Coverage below 90%/u);
  const unloadedKey = join(repo.root, "lib/unloaded.ts");
  const unloadedSummary = result.summary?.[unloadedKey];
  assert.ok(unloadedSummary, `expected unloaded summary for ${unloadedKey}`);
  assert.equal(unloadedSummary.functions.total, 1);
  assert.equal(unloadedSummary.functions.covered, 0);
  assert.equal(unloadedSummary.branches.total, 2);
  assert.equal(unloadedSummary.branches.covered, 0);
});

test("verified SWC emit binding refuses tampered sourcesContent, missing metadata, symlinked emits, wrong source target, and oversized V8 ranges fail-closed", async (t) => {
  const cases = [
    {
      name: "tampered sourcesContent bytes",
      tamper: `
        const serialized = fs.readFileSync(emit, "utf8");
        const idx = serialized.lastIndexOf("\\n// denoCacheMetadata=");
        const runtimeCode = serialized.slice(0, idx);
        const tail = serialized.slice(idx);
        const match = [...runtimeCode.matchAll(/#\\s*sourceMappingURL=(.*)\\s*$/gm)].at(-1);
        const sep = ";base64,";
        const sm = JSON.parse(Buffer.from(match[1].slice(match[1].indexOf(sep) + sep.length), "base64").toString("utf8"));
        sm.sourcesContent = ["export const tampered = true;\\n"];
        const replaced = runtimeCode.slice(0, match.index) + "# sourceMappingURL=data:application/json;base64," + Buffer.from(JSON.stringify(sm)).toString("base64");
        fs.writeFileSync(emit, replaced + tail);
      `,
      expected: /Coverage executed transformation does not match original bytes/u,
    },
    {
      name: "stripped denoCacheMetadata marker",
      tamper: `
        const serialized = fs.readFileSync(emit, "utf8");
        const idx = serialized.lastIndexOf("\\n// denoCacheMetadata=");
        fs.writeFileSync(emit, serialized.slice(0, idx));
      `,
      expected: /Coverage executed transformation has no cache metadata/u,
    },
    {
      name: "symlinked emit file",
      tamper: `
        const copy = emit + ".real";
        fs.renameSync(emit, copy);
        fs.symlinkSync(copy, emit);
      `,
      expected: /Coverage executed transformation is missing/u,
    },
    {
      name: "sourceMap pointing to a different source file",
      tamper: `
        const serialized = fs.readFileSync(emit, "utf8");
        const idx = serialized.lastIndexOf("\\n// denoCacheMetadata=");
        const runtimeCode = serialized.slice(0, idx);
        const tail = serialized.slice(idx);
        const match = [...runtimeCode.matchAll(/#\\s*sourceMappingURL=(.*)\\s*$/gm)].at(-1);
        const sep = ";base64,";
        const sm = JSON.parse(Buffer.from(match[1].slice(match[1].indexOf(sep) + sep.length), "base64").toString("utf8"));
        const other = path.join(denoDir, "other.ts");
        fs.writeFileSync(other, "export const x = 1;\\n");
        sm.sources = [url.pathToFileURL(other).href];
        const replaced = runtimeCode.slice(0, match.index) + "# sourceMappingURL=data:application/json;base64," + Buffer.from(JSON.stringify(sm)).toString("base64");
        fs.writeFileSync(emit, replaced + tail);
      `,
      expected: /Coverage executed source map does not point at the original file/u,
    },
    {
      name: "missing inline source map with decoy comment-like string",
      tamper: `
        const serialized = fs.readFileSync(emit, "utf8");
        const idx = serialized.lastIndexOf("\\n// denoCacheMetadata=");
        const runtimeCode = serialized.slice(0, idx);
        const tail = serialized.slice(idx);
        const stripped = runtimeCode.replace(/\\n\\/\\/#\\s*sourceMappingURL=.*$/u, "");
        fs.writeFileSync(emit, stripped + '\\nconst decoy = "# sourceMappingURL=data:application/json;base64,e30=";' + tail);
      `,
      expected: /Coverage executed transformation has no inline source map/u,
    },
    {
      name: "corrupt base64 source map payload",
      tamper: `
        const serialized = fs.readFileSync(emit, "utf8");
        const idx = serialized.lastIndexOf("\\n// denoCacheMetadata=");
        const runtimeCode = serialized.slice(0, idx);
        const tail = serialized.slice(idx);
        const replaced = runtimeCode.replace(/(\\/\\/#\\s*sourceMappingURL=.*base64,[A-Za-z0-9+/]+=*)$/u, "$1!!!");
        fs.writeFileSync(emit, replaced + tail);
      `,
      expected: /Coverage executed source map is not base64 encoded/u,
    },
    {
      name: "non-data-URI sourceMappingURL",
      tamper: `
        const serialized = fs.readFileSync(emit, "utf8");
        const idx = serialized.lastIndexOf("\\n// denoCacheMetadata=");
        const runtimeCode = serialized.slice(0, idx);
        const tail = serialized.slice(idx);
        const replaced = runtimeCode.replace(/(\\/\\/#\\s*sourceMappingURL=).*$/u, "$1https://evil.invalid/map;base64,e30=");
        fs.writeFileSync(emit, replaced + tail);
      `,
      expected: /Coverage executed source map is not base64 encoded/u,
    },
    {
      name: "malformed JSON in inline source map",
      tamper: `
        const serialized = fs.readFileSync(emit, "utf8");
        const idx = serialized.lastIndexOf("\\n// denoCacheMetadata=");
        const runtimeCode = serialized.slice(0, idx);
        const tail = serialized.slice(idx);
        const badB64 = Buffer.from("{broken", "utf8").toString("base64");
        const replaced = runtimeCode.replace(/(\\/\\/#\\s*sourceMappingURL=).*$/u, "$1data:application/json;base64," + badB64);
        fs.writeFileSync(emit, replaced + tail);
      `,
      expected: /Coverage executed source map is malformed/u,
    },
    {
      name: "missing sourcesContent[0]",
      tamper: `
        const serialized = fs.readFileSync(emit, "utf8");
        const idx = serialized.lastIndexOf("\\n// denoCacheMetadata=");
        const runtimeCode = serialized.slice(0, idx);
        const tail = serialized.slice(idx);
        const match = [...runtimeCode.matchAll(/#\\s*sourceMappingURL=(.*)\\s*$/gm)].at(-1);
        const sep = ";base64,";
        const sm = JSON.parse(Buffer.from(match[1].slice(match[1].indexOf(sep) + sep.length), "base64").toString("utf8"));
        delete sm.sourcesContent;
        const replaced = runtimeCode.slice(0, match.index) + "# sourceMappingURL=data:application/json;base64," + Buffer.from(JSON.stringify(sm)).toString("base64");
        fs.writeFileSync(emit, replaced + tail);
      `,
      expected: /Coverage executed transformation does not bind exactly one original source/u,
    },
    {
      name: "non-empty sourceRoot",
      tamper: `
        const serialized = fs.readFileSync(emit, "utf8");
        const idx = serialized.lastIndexOf("\\n// denoCacheMetadata=");
        const runtimeCode = serialized.slice(0, idx);
        const tail = serialized.slice(idx);
        const match = [...runtimeCode.matchAll(/#\\s*sourceMappingURL=(.*)\\s*$/gm)].at(-1);
        const sep = ";base64,";
        const sm = JSON.parse(Buffer.from(match[1].slice(match[1].indexOf(sep) + sep.length), "base64").toString("utf8"));
        sm.sourceRoot = "/other/";
        const replaced = runtimeCode.slice(0, match.index) + "# sourceMappingURL=data:application/json;base64," + Buffer.from(JSON.stringify(sm)).toString("base64");
        fs.writeFileSync(emit, replaced + tail);
      `,
      expected: /Coverage executed source map has unsupported sourceRoot/u,
    },
    {
      name: "empty mappings silently dropping executable statements",
      tamper: `
        const serialized = fs.readFileSync(emit, "utf8");
        const idx = serialized.lastIndexOf("\\n// denoCacheMetadata=");
        const runtimeCode = serialized.slice(0, idx);
        const tail = serialized.slice(idx);
        const match = [...runtimeCode.matchAll(/#\\s*sourceMappingURL=(.*)\\s*$/gm)].at(-1);
        const sep = ";base64,";
        const sm = JSON.parse(Buffer.from(match[1].slice(match[1].indexOf(sep) + sep.length), "base64").toString("utf8"));
        sm.mappings = "";
        const replaced = runtimeCode.slice(0, match.index) + "# sourceMappingURL=data:application/json;base64," + Buffer.from(JSON.stringify(sm)).toString("base64");
        fs.writeFileSync(emit, replaced + tail);
      `,
      expected: /Coverage executed source map dropped/u,
    },
    {
      name: "corrupt VLQ mappings",
      tamper: `
        const serialized = fs.readFileSync(emit, "utf8");
        const idx = serialized.lastIndexOf("\\n// denoCacheMetadata=");
        const runtimeCode = serialized.slice(0, idx);
        const tail = serialized.slice(idx);
        const match = [...runtimeCode.matchAll(/#\\s*sourceMappingURL=(.*)\\s*$/gm)].at(-1);
        const sep = ";base64,";
        const sm = JSON.parse(Buffer.from(match[1].slice(match[1].indexOf(sep) + sep.length), "base64").toString("utf8"));
        sm.mappings = "AAAA;!@#$";
        const replaced = runtimeCode.slice(0, match.index) + "# sourceMappingURL=data:application/json;base64," + Buffer.from(JSON.stringify(sm)).toString("base64");
        fs.writeFileSync(emit, replaced + tail);
      `,
      expected: /Coverage executed source map has invalid mappings/u,
    },
    {
      name: "out-of-range VLQ mapping line outside original source",
      tamper: `
        const serialized = fs.readFileSync(emit, "utf8");
        const idx = serialized.lastIndexOf("\\n// denoCacheMetadata=");
        const runtimeCode = serialized.slice(0, idx);
        const tail = serialized.slice(idx);
        const match = [...runtimeCode.matchAll(/#\\s*sourceMappingURL=(.*)\\s*$/gm)].at(-1);
        const sep = ";base64,";
        const sm = JSON.parse(Buffer.from(match[1].slice(match[1].indexOf(sep) + sep.length), "base64").toString("utf8"));
        sm.mappings = "AAgHAA";
        const replaced = runtimeCode.slice(0, match.index) + "# sourceMappingURL=data:application/json;base64," + Buffer.from(JSON.stringify(sm)).toString("base64");
        fs.writeFileSync(emit, replaced + tail);
      `,
      expected: /Coverage executed source map maps outside original source/u,
    },
    {
      name: "V8 range exceeding runtimeCode length",
      tamper: `
        const covDir = process.env.DENO_COVERAGE_DIR;
        assert.ok(covDir);
        const memberUrl = url.pathToFileURL(memberPath).href;
        fs.writeFileSync(
          path.join(covDir, "oversized.json"),
          JSON.stringify({
            scriptId: "9999",
            url: memberUrl,
            functions: [{ functionName: "", isBlockCoverage: true, ranges: [{ startOffset: 0, endOffset: 99999999, count: 1 }] }],
          }),
        );
      `,
      expected: /Coverage range exceeds executed transformation/u,
    },
  ];

  for (const item of cases) {
    await t.test(item.name, (t) => {
      const repo = createCollectorRepo(t, {
        testBody: `
  const fs = await import("node:fs");
  const path = await import("node:path");
  const url = await import("node:url");
  const deno = process.env.SUPERMAN_DENO_BIN;
  assert.ok(deno);
  const libDir = dirname(dirname(fileURLToPath(import.meta.url)));
  const memberPath = fs.realpathSync(join(libDir, "measured.ts"));
  const res = runOwned(deno, ["run", ...${JSON.stringify(denoProfile())}, memberPath], {
    cwd: libDir,
    env: { ...process.env },
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  assert.equal(res.status, 0, res.stderr);
  const denoDir = process.env.DENO_DIR;
  assert.ok(denoDir, "collector must provide isolated DENO_DIR");
  const emit = path.join(denoDir, "gen", "file", memberPath.replace(/^\\//u, "") + ".js");
  assert.ok(fs.existsSync(emit), "expected cached SWC emit at " + emit);
  ${item.tamper}
`,
      });
      const result = repo.run();
      assert.equal(result.status, 1, result.output);
      assert.match(result.output, item.expected);
      assert.equal(result.receipt, undefined, "tampered emit must not publish a receipt");
    });
  }
});

test("Deno coverage collector validates CLI modes, policy schema, collector attribution, tool pins, and exclusions", async (t) => {
  const modeRepo = createCollectorRepo(t);
  for (const badArgs of [["--mode", "affected"], ["--mode"], ["--branches", "0"]]) {
    const res = modeRepo.run(badArgs);
    assert.equal(res.status, 1, res.output);
    assert.match(res.output, /Usage: coverage\.ts/u);
  }
  const inc = modeRepo.run(["--mode", "incremental"]);
  assert.equal(inc.status, 0, inc.output);
  assert.equal(inc.receipt?.requestedMode, "incremental");
  assert.match(String(inc.receipt?.fallbackReason ?? ""), /incremental coverage reuse is not activated/u);
  const nightly = modeRepo.run(["--mode", "nightly"]);
  assert.equal(nightly.status, 0, nightly.output);
  assert.equal(nightly.receipt?.requestedMode, "nightly");
  assert.equal(nightly.receipt?.fallbackReason, null);

  for (const [name, mutate, expected] of [
    [
      "missing deno scope declaration",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        const p = JSON.parse(readFileSync(join(repo.root, ".superman/ci/coverage.json"), "utf8"));
        delete p.deno;
        repo.write(".superman/ci/coverage.json", JSON.stringify(p));
      },
      /Coverage policy requires a declared Deno inventory/u,
    ],
    [
      "mismatched collector attribution",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        const p = JSON.parse(readFileSync(join(repo.root, ".superman/ci/coverage.json"), "utf8"));
        p.deno.collector = ".superman/deno-bootstrap/other.ts";
        repo.write(".superman/ci/coverage.json", JSON.stringify(p));
      },
      /Coverage Deno collector is not the declared collector/u,
    ],
    [
      "Node pin mismatch",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        const b = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
        b.tools.node = "0";
        repo.write(".superman/ci/bootstrap.json", JSON.stringify(b));
      },
      /Coverage Node pin mismatch/u,
    ],
    [
      "c8 pin mismatch",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        const b = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
        b.tools.c8 = "11.0.0";
        repo.write(".superman/ci/bootstrap.json", JSON.stringify(b));
      },
      /Coverage c8 pin mismatch/u,
    ],
    [
      "vitest pin mismatch",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        const b = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
        b.tools.vitest = "5.0.4";
        repo.write(".superman/ci/bootstrap.json", JSON.stringify(b));
      },
      /Coverage vitest pin mismatch/u,
    ],
    [
      "lowered floor below 90%",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        const p = JSON.parse(readFileSync(join(repo.root, ".superman/ci/coverage.json"), "utf8"));
        p.minimum.branches = 89;
        repo.write(".superman/ci/coverage.json", JSON.stringify(p));
      },
      /Coverage policy requires at least 90%/u,
    ],
    [
      "unreviewed exclusion",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        const p = JSON.parse(readFileSync(join(repo.root, ".superman/ci/coverage.json"), "utf8"));
        p.exclude.push("lib/extra.ts");
        repo.write(".superman/ci/coverage.json", JSON.stringify(p));
      },
      /Coverage exclusions require reviewed test-only modeling/u,
    ],
  ] as const) {
    await t.test(name, (t) => {
      const repo = createCollectorRepo(t);
      mutate(repo);
      repo.git("add", "--all");
      repo.git("commit", "--quiet", "-m", name);
      const res = repo.run();
      assert.equal(res.status, 1, res.output);
      assert.match(res.output, expected);
      assert.equal(res.receipt, undefined);
    });
  }
});

test("Deno coverage collector validates inventory completeness, runtime reachability, suppressions, aliases, emit errors, and input integrity", async (t) => {
  // 1. Tracked symlink (non-source) is fingerprinted via readlinkSync and type-only import is ignored.
  const okRepo = createCollectorRepo(t, {
    members: {
      "lib/measured.ts":
        'import type { T } from "./types.d.ts";\nimport { support } from "../src/support.test.ts";\nexport function measured(value: number): T {\n  return (value > 0 ? value : -value) + support();\n}\nconsole.log(measured(1), measured(-1));\n',
    },
    extraFiles: {
      "lib/types.d.ts": "export type T = number;\n",
      "src/support.test.ts": "export function support(): number { return 0; }\n",
      "docs/target.txt": "note\n",
    },
  });
  symlinkSync("target.txt", join(okRepo.root, "docs/link.txt"));
  okRepo.git("add", "--all");
  okRepo.git("commit", "--quiet", "-m", "tracked symlink and type-only import");
  const okRes = okRepo.run();
  assert.equal(okRes.status, 0, okRes.output);

  for (const [name, setup, expected] of [
    [
      "missing declared member",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        const p = JSON.parse(readFileSync(join(repo.root, ".superman/ci/coverage.json"), "utf8"));
        p.deno.members.push("lib/absent.ts");
        repo.write(".superman/ci/coverage.json", JSON.stringify(p));
      },
      /Coverage Deno inventory is missing a declared member: lib\/absent\.ts/u,
    ],
    [
      "symlinked declared member",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        repo.write("docs/real.txt", "export const x = 1;\n");
        symlinkSync("../docs/real.txt", join(repo.root, "lib/alias.ts"));
        const p = JSON.parse(readFileSync(join(repo.root, ".superman/ci/coverage.json"), "utf8"));
        p.deno.members.push("lib/alias.ts");
        repo.write(".superman/ci/coverage.json", JSON.stringify(p));
      },
      /Coverage source must be a regular file: lib\/alias\.ts/u,
    ],
    [
      "member outside declared scope patterns",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        repo.write("other/outside.ts", "export const x = 1;\n");
        const p = JSON.parse(readFileSync(join(repo.root, ".superman/ci/coverage.json"), "utf8"));
        p.deno.members.push("other/outside.ts");
        repo.write(".superman/ci/coverage.json", JSON.stringify(p));
      },
      /Coverage Deno inventory member matches no declared scope: other\/outside\.ts/u,
    ],
    [
      "undeclared source file in Deno root",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        repo.write("lib/extra.ts", "export const extra = 1;\n");
      },
      /Coverage scope does not model source file: lib\/extra\.ts/u,
    ],
    [
      "runtime-reachable excluded module via static import",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        repo.write("test/hidden.ts", "export const h = 1;\n");
        repo.write("lib/measured.ts", 'import { h } from "../test/hidden.ts";\nconsole.log(h);\n');
      },
      /Coverage scope does not model runtime-reachable excluded module: test\/hidden\.ts/u,
    ],
    [
      "runtime-reachable excluded module via child script",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        repo.write("test/child.test.ts", "export const c = 1;\n");
        repo.write("lib/measured.ts", "export const cmd = \"execFileSync('node', ['test/child.test.ts'])\";\n");
      },
      /Coverage scope does not model runtime-reachable excluded module: test\/child\.test\.ts/u,
    ],
    [
      "unmodeled source file outside Deno root",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        repo.write("tools/extra.ts", "export const extra = 1;\n");
      },
      /Coverage scope does not model source file: tools\/extra\.ts/u,
    ],
    [
      "unmodeled executable script",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        repo.write("bin/helper", "#!/bin/sh\necho hi\n", 0o755);
      },
      /Coverage scope does not model repository runtime code: bin\/helper/u,
    ],
    [
      "missing process tests",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        rmSync(join(repo.root, "lib/tests/measured.test.ts"));
      },
      /Coverage requires source inventory and process tests/u,
    ],
    [
      "source map directive in source file",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        repo.write(
          "lib/measured.ts",
          `export const x = 1;\n${"//"}${"#"} sourceMappingURL=data:application/json;base64,e30=\n`,
        );
      },
      /Coverage source maps require reviewed input modeling: lib\/measured\.ts/u,
    ],
    [
      "coverage suppression comment in source file",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        repo.write("lib/measured.ts", `/* ${"c8"} ignore next */\nexport const x = 1;\nconsole.log(x);\n`);
      },
      /Coverage suppression is forbidden: lib\/measured\.ts/u,
    ],
    [
      "symlinked .superman-ci output parent",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        symlinkSync(".superman", join(repo.root, ".superman-ci"), "dir");
      },
      /Coverage output cannot be an alias/u,
    ],
    [
      "Deno emit failure on broken relative import",
      (repo: ReturnType<typeof createCollectorRepo>) => {
        repo.write("lib/measured.ts", 'import "./does-not-exist.ts";\nexport const x = 1;\n');
      },
      /Coverage Deno emit failed/u,
    ],
  ] as const) {
    await t.test(name, (t) => {
      const repo = createCollectorRepo(t);
      setup(repo);
      repo.git("add", "--all");
      repo.git("commit", "--quiet", "--allow-empty", "-m", name);
      const res = repo.run();
      assert.equal(res.status, 1, res.output);
      assert.match(res.output, expected);
      assert.equal(res.receipt, undefined);
    });
  }

  // Test-time process test failure, input mutation, and output alias inside test
  const failingTest = createCollectorRepo(t, { testBody: 'assert.fail("boom");' });
  const rFail = failingTest.run();
  assert.equal(rFail.status, 1, rFail.output);
  assert.match(rFail.output, /Coverage process tests failed/u);

  const mutatingTest = createCollectorRepo(t, {
    testBody: `
      const fs = await import("node:fs");
      fs.writeFileSync(join(dirname(dirname(fileURLToPath(import.meta.url))), "measured.ts"), "export const mutated = 1;\\n");
    `,
  });
  const rMut = mutatingTest.run();
  assert.equal(rMut.status, 1, rMut.output);
  assert.match(rMut.output, /Coverage inputs changed/u);

  const aliasDirTest = createCollectorRepo(t, {
    testBody: `
      const fs = await import("node:fs");
      const path = await import("node:path");
      const covDir = process.env.DENO_COVERAGE_DIR;
      assert.ok(covDir);
      const target = path.join(path.dirname(covDir), "alias-target");
      fs.mkdirSync(target, { recursive: true });
      fs.symlinkSync(target, path.join(path.dirname(covDir), "deno"), "dir");
    `,
  });
  const rAliasDir = aliasDirTest.run();
  assert.equal(rAliasDir.status, 1, rAliasDir.output);
  assert.match(rAliasDir.output, /Coverage output cannot be an alias/u);

  const aliasFileTest = createCollectorRepo(t, {
    testBody: `
      const fs = await import("node:fs");
      const path = await import("node:path");
      const covDir = process.env.DENO_COVERAGE_DIR;
      assert.ok(covDir);
      const sentinel = path.join(path.dirname(covDir), "sentinel.json");
      fs.writeFileSync(sentinel, "{}");
      fs.symlinkSync(sentinel, path.join(path.dirname(covDir), "coverage-receipt.json"));
    `,
  });
  const rAliasFile = aliasFileTest.run();
  assert.equal(rAliasFile.status, 1, rAliasFile.output);
  assert.match(rAliasFile.output, /Coverage output cannot be an alias/u);

  // Temporary DENO_DIR is always removed in finally on both passing and failing runs
  const markerDir = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-dir-cleanup-")));
  t.after(() => rmSync(markerDir, { recursive: true, force: true }));
  const passMarker = join(markerDir, "pass.txt");
  const failMarker = join(markerDir, "fail.txt");
  const passCleanup = createCollectorRepo(t, {
    testBody: `
      const fs = await import("node:fs");
      const deno = process.env.SUPERMAN_DENO_BIN;
      assert.ok(deno);
      assert.ok(process.env.DENO_DIR);
      fs.writeFileSync(${JSON.stringify(passMarker)}, process.env.DENO_DIR);
      const libDir = dirname(dirname(fileURLToPath(import.meta.url)));
      const res = runOwned(deno, ["run", ...${JSON.stringify(denoProfile())}, join(libDir, "measured.ts")], {
        cwd: libDir,
        env: { ...process.env },
        encoding: "utf8",
        shell: false,
        timeout: 60_000,
      });
      assert.equal(res.status, 0, res.stderr);
    `,
  });
  assert.equal(passCleanup.run().status, 0);
  const recordedPassDir = readFileSync(passMarker, "utf8").trim();
  assert.ok(recordedPassDir.includes("superman-deno-emit-"), recordedPassDir);
  assert.equal(existsSync(recordedPassDir), false, `leaked temp DENO_DIR on pass: ${recordedPassDir}`);

  const failCleanup = createCollectorRepo(t, {
    testBody: `
      const fs = await import("node:fs");
      assert.ok(process.env.DENO_DIR);
      fs.writeFileSync(${JSON.stringify(failMarker)}, process.env.DENO_DIR);
      assert.fail("boom");
    `,
  });
  assert.equal(failCleanup.run().status, 1);
  const recordedFailDir = readFileSync(failMarker, "utf8").trim();
  assert.ok(recordedFailDir.includes("superman-deno-emit-"), recordedFailDir);
  assert.equal(existsSync(recordedFailDir), false, `leaked temp DENO_DIR on failure: ${recordedFailDir}`);
});
