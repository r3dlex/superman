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
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixtureEnvironment, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";
import {
  assertRunnerFailureFields,
  explicitDeno,
  formatRunDiagnostic,
  runGit,
  withDenoBinary,
} from "./run-diagnostic.test.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const denoRoot = join(repository, ".superman/deno-bootstrap");
const collectorPath = realpathSync(join(denoRoot, "coverage.ts"));
const rawFixturePath = realpathSync(join(repository, ".superman/ci/raw-fixture.ts"));
const isolated = fixtureEnvironment();

type CollectorRun = ReturnType<ReturnType<typeof createCollectorRepo>["run"]>;

function assertCollectorFail(res: CollectorRun, expected: RegExp, label?: string) {
  assert.equal(res.status, 1, formatRunDiagnostic(res, label));
  assert.match(res.output, expected, formatRunDiagnostic(res, label));
  assert.equal(res.receipt, undefined, formatRunDiagnostic(res, label));
}

function assertFloorFail(res: CollectorRun, scope: string) {
  assert.equal(res.status, 1, formatRunDiagnostic(res));
  assert.equal(res.receipt?.verdict, "fail", formatRunDiagnostic(res));
  assert.deepEqual(res.receipt?.carriedObligations, [], formatRunDiagnostic(res));
  assert.match(res.output, new RegExp(`Coverage below 90%:.*\\(${scope}\\)`, "u"), formatRunDiagnostic(res));
}

async function assertPatchedFailCases(
  t: TestContext,
  cases: readonly (readonly [string, (p: Record<string, unknown>) => void, Record<string, string>, RegExp])[],
) {
  for (const [name, patch, extra, expected] of cases) {
    await t.test(name, (t) => {
      const repo = createCollectorRepo(t, { extraFiles: extra, policyPatch: patch });
      assertCollectorFail(repo.run(), expected, name);
    });
  }
}

function denoProfile(): string[] {
  return [...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS];
}

function coverageShimPath(t: TestContext, nodeScript: string): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "superman-coverage-shim-path-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, "node"), nodeScript, { mode: 0o755 });
  const git = (process.env.PATH ?? "")
    .split(delimiter)
    .map((entry) => join(entry, "git"))
    .find((candidate) => existsSync(candidate));
  assert.ok(git, "git executable is required on PATH");
  symlinkSync(realpathSync(git), join(directory, "git"));
  return directory;
}

function createCollectorRepo(
  t: TestContext,
  options: {
    members?: Record<string, string>;
    testBody?: string;
    extraFiles?: Record<string, string>;
    minimum?: number;
    policyPatch?: (policy: Record<string, unknown>) => void;
    includeVitestConfig?: boolean;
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
  assert.equal(res.status, 0, formatSpawnDiagnostic(res));
`;
  write(
    "lib/tests/measured.test.ts",
    `import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runOwned } from ${JSON.stringify(`file://${rawFixturePath}`)};
import { formatSpawnDiagnostic } from ${JSON.stringify(pathToFileURL(join(denoRoot, "tests/run-diagnostic.test.ts")).href)};
test("measures deno fixture member", async () => {
${options.testBody ?? defaultRunner}
});
`,
  );
  mkdirSync(join(root, ".superman/ci"), { recursive: true });
  copyFileSync(join(repository, ".superman/ci/bootstrap.json"), join(root, ".superman/ci/bootstrap.json"));
  copyFileSync(join(repository, "package.json"), join(root, "package.json"));
  if (options.includeVitestConfig) {
    copyFileSync(join(repository, "vitest.config.ts"), join(root, "vitest.config.ts"));
  }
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
  options.policyPatch?.(policy);
  write(".superman/ci/coverage.json", JSON.stringify(policy));
  for (const [file, content] of Object.entries(options.extraFiles ?? {})) write(file, content);

  const git = (...args: string[]) => runGit(root, isolated, ...args);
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
    const afterDirs = existsSync(join(root, ".superman-ci"))
      ? readdirSync(join(root, ".superman-ci")).filter((name) => name.startsWith("coverage-deno-"))
      : [];
    const created = afterDirs.find((name) => !beforeDirs.has(name));
    const reportDir = created ? join(root, ".superman-ci", created) : undefined;
    const receiptPath = reportDir ? join(reportDir, "coverage-receipt.json") : undefined;
    const summaryPath = reportDir ? join(reportDir, "deno", "coverage-summary.json") : undefined;
    return {
      status: res.status,
      signal: res.signal,
      errorCode: (res.error as NodeJS.ErrnoException | undefined)?.code ?? null,
      output: `${res.stdout ?? ""}${res.stderr ?? ""}`,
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
  assert.equal(result.status, 0, formatRunDiagnostic(result));
  assert.equal(result.receipt?.verdict, "pass", formatRunDiagnostic(result));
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
  assert.equal(result.status, 1, formatRunDiagnostic(result));
  assert.equal(result.receipt?.verdict, "fail", formatRunDiagnostic(result));
  assert.deepEqual(result.receipt?.carriedObligations, []);
  assert.match(result.output, /Coverage below 90%/u, formatRunDiagnostic(result));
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
  assert.equal(res.status, 0, formatSpawnDiagnostic(res));
  const denoDir = process.env.DENO_DIR;
  assert.ok(denoDir, "collector must provide isolated DENO_DIR");
  const emit = path.join(denoDir, "gen", "file", memberPath.replace(/^\\//u, "") + ".js");
  assert.ok(fs.existsSync(emit), "expected cached SWC emit at " + emit);
  ${item.tamper}
`,
      });
      const result = repo.run();
      assert.equal(result.status, 1, formatRunDiagnostic(result, item.name));
      assert.match(result.output, item.expected, formatRunDiagnostic(result, item.name));
      assert.equal(result.receipt, undefined, "tampered emit must not publish a receipt");
    });
  }
});

test("Deno coverage collector validates CLI modes, policy schema, collector attribution, tool pins, and exclusions", async (t) => {
  const modeRepo = createCollectorRepo(t);
  for (const badArgs of [["--mode", "affected"], ["--mode"], ["--branches", "0"]]) {
    const res = modeRepo.run(badArgs);
    assert.equal(res.status, 1, formatRunDiagnostic(res, badArgs.join(" ")));
    assert.match(res.output, /Usage: coverage\.ts/u, formatRunDiagnostic(res, badArgs.join(" ")));
  }
  const inc = modeRepo.run(["--mode", "incremental"]);
  assert.equal(inc.status, 0, formatRunDiagnostic(inc));
  assert.equal(inc.receipt?.requestedMode, "incremental");
  assert.match(String(inc.receipt?.fallbackReason ?? ""), /incremental coverage reuse is not activated/u);
  const nightly = modeRepo.run(["--mode", "nightly"]);
  assert.equal(nightly.status, 0, formatRunDiagnostic(nightly));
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
      assertCollectorFail(res, expected, name);
    });
  }
});

test("Deno coverage collector validates inventory completeness, runtime reachability, suppressions, aliases, emit errors, and input integrity", async (t) => {
  // 1. Tracked symlink (non-source) is fingerprinted via readlinkSync, type-only import is ignored,
  //    and runtime-reachable excluded product module is attributed to product and measured via Vitest.
  const okRepo = createCollectorRepo(t, {
    includeVitestConfig: true,
    members: {
      "lib/measured.ts":
        'import type { T } from "./types.d.ts";\nimport { support } from "../src/support.test.ts";\nexport function measured(value: number): T {\n  return (value > 0 ? value : -value) + support();\n}\nconsole.log(measured(1), measured(-1));\n',
    },
    extraFiles: {
      "lib/types.d.ts": "export type T = number;\n",
      "src/support.test.ts": "export function support(): number { return 0; }\n",
      "test/support-check.test.ts":
        'import { expect, test } from "vitest";\nimport { support } from "../src/support.test.ts";\ntest("covers attributed product support", () => expect(support()).toBe(0));\n',
      "docs/target.txt": "note\n",
    },
  });
  symlinkSync("target.txt", join(okRepo.root, "docs/link.txt"));
  okRepo.git("add", "--all");
  okRepo.git("commit", "--quiet", "-m", "tracked symlink and type-only import");
  const okRes = okRepo.run();
  assert.equal(okRes.status, 0, formatRunDiagnostic(okRes));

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
      /Coverage Deno emit failed \(status=1, signal=null, error\.code=null\)/u,
    ],
  ] as const) {
    await t.test(name, (t) => {
      const repo = createCollectorRepo(t);
      setup(repo);
      repo.git("add", "--all");
      repo.git("commit", "--quiet", "--allow-empty", "-m", name);
      const res = repo.run();
      assertCollectorFail(res, expected, name);
    });
  }

  // Test-time process test failure, input mutation, and output alias inside test
  const failingTest = createCollectorRepo(t, { testBody: 'assert.fail("boom");' });
  const rFail = failingTest.run();
  assert.equal(rFail.status, 1, formatRunDiagnostic(rFail));
  assert.match(
    rFail.output,
    /Coverage process tests failed \(status=1, signal=null, error\.code=null\)/u,
    formatRunDiagnostic(rFail),
  );

  const mutatingTest = createCollectorRepo(t, {
    testBody: `
      const fs = await import("node:fs");
      fs.writeFileSync(join(dirname(dirname(fileURLToPath(import.meta.url))), "measured.ts"), "export const mutated = 1;\\n");
    `,
  });
  const rMut = mutatingTest.run();
  assert.equal(rMut.status, 1, formatRunDiagnostic(rMut));
  assert.match(rMut.output, /Coverage inputs changed/u, formatRunDiagnostic(rMut));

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
  assert.equal(rAliasDir.status, 1, formatRunDiagnostic(rAliasDir));
  assert.match(rAliasDir.output, /Coverage output cannot be an alias/u, formatRunDiagnostic(rAliasDir));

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
  assert.equal(rAliasFile.status, 1, formatRunDiagnostic(rAliasFile));
  assert.match(rAliasFile.output, /Coverage output cannot be an alias/u, formatRunDiagnostic(rAliasFile));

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
      assert.equal(res.status, 0, formatSpawnDiagnostic(res));
    `,
  });
  const passRes = passCleanup.run();
  assert.equal(passRes.status, 0, formatRunDiagnostic(passRes));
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
  const failRes = failCleanup.run();
  assert.equal(failRes.status, 1, formatRunDiagnostic(failRes));
  const recordedFailDir = readFileSync(failMarker, "utf8").trim();
  assert.ok(recordedFailDir.includes("superman-deno-emit-"), recordedFailDir);
  assert.equal(existsSync(recordedFailDir), false, `leaked temp DENO_DIR on failure: ${recordedFailDir}`);
});

function createUnifiedRepo(
  t: TestContext,
  options: {
    denoSource?: string;
    productSource?: string;
    productExtra?: Record<string, string>;
    productTest?: string;
    rulesSource?: string;
    rulesExtra?: Record<string, string>;
    rulesTest?: string;
    useNodeKey?: boolean;
    rulesAsObject?: boolean;
    policyPatch?: (policy: Record<string, unknown>) => void;
    extraFiles?: Record<string, string>;
    minimum?: number;
  } = {},
) {
  const extraFiles: Record<string, string> = {
    "src/calc.ts":
      options.productSource ??
      "export function clamp(n: number): number {\n  if (n < 0) return 0;\n  return n > 10 ? 10 : n;\n}\n",
    "test/calc.test.ts":
      options.productTest ??
      'import { expect, test } from "vitest";\nimport { clamp } from "../src/calc.ts";\ntest("clamp covers all branches", () => {\n  expect(clamp(-1)).toBe(0);\n  expect(clamp(5)).toBe(5);\n  expect(clamp(20)).toBe(10);\n});\n',
    ".archgate/adrs/DEMO-001.rules.ts":
      options.rulesSource ??
      'export function evaluateRule(flag: boolean): string {\n  return flag ? "allow" : "deny";\n}\n',
    ".superman/ci/rules.test.ts":
      options.rulesTest ??
      'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { evaluateRule } from "../../.archgate/adrs/DEMO-001.rules.ts";\ntest("covers demo rule", () => {\n  assert.equal(evaluateRule(true), "allow");\n  assert.equal(evaluateRule(false), "deny");\n});\n',
    ...(options.productExtra ?? {}),
    ...(options.rulesExtra ?? {}),
    ...(options.extraFiles ?? {}),
  };
  return createCollectorRepo(t, {
    includeVitestConfig: true,
    minimum: options.minimum,
    members: options.denoSource ? { "lib/measured.ts": options.denoSource } : undefined,
    extraFiles,
    policyPatch(policy) {
      if (options.useNodeKey) {
        delete policy.rules;
        policy.node = [".archgate/adrs/*.rules.ts"];
        policy.tests = [".superman/ci/rules.test.ts"];
      } else if (options.rulesAsObject) {
        delete policy.node;
        policy.rules = {
          patterns: [".archgate/adrs/*.rules.ts"],
          tests: [".superman/ci/rules.test.ts"],
        };
        policy.tests = [];
      } else {
        delete policy.node;
        policy.rules = [".archgate/adrs/*.rules.ts"];
        policy.tests = [".superman/ci/rules.test.ts"];
      }
      options.policyPatch?.(policy);
    },
  });
}

test("unified collector measures deno, product, and rules inventories with exact aggregate totals and zero carried obligations", (t) => {
  const repo = createUnifiedRepo(t);
  const res = repo.run();
  assert.equal(res.status, 0, formatRunDiagnostic(res));
  assert.ok(res.reportDir, formatRunDiagnostic(res, "expected report directory"));
  assert.ok(res.receipt, formatRunDiagnostic(res, "expected receipt"));
  assert.equal(res.receipt.verdict, "pass", formatRunDiagnostic(res));
  assert.equal(res.receipt.mergeAuthority, "none");
  assert.deepEqual(res.receipt.carriedObligations, []);
  assert.equal(res.receipt.candidateMeasurement, null);
  assert.deepEqual(res.receipt.sources, [".archgate/adrs/DEMO-001.rules.ts", "lib/measured.ts", "src/calc.ts"]);

  const inventories = res.receipt.inventories as Record<
    string,
    { files: number; total: Record<string, { covered: number; total: number; pct: number; skipped: number }> }
  >;
  assert.deepEqual(Object.keys(inventories).sort(), ["deno", "product", "rules"]);
  const total = res.receipt.total as Record<string, { covered: number; total: number; pct: number; skipped: number }>;
  for (const name of ["deno", "product", "rules"] as const) {
    assert.equal(inventories[name].files, 1, `${name} file count`);
    assert.ok(existsSync(join(res.reportDir, name, "coverage-final.json")), `${name} coverage-final.json`);
    assert.ok(existsSync(join(res.reportDir, name, "coverage-summary.json")), `${name} coverage-summary.json`);
    for (const metric of ["lines", "statements", "branches", "functions"] as const) {
      assert.ok(inventories[name].total[metric].total > 0, `${name}.${metric} non-empty`);
      assert.equal(inventories[name].total[metric].pct, 100, `${name}.${metric} 100%`);
      assert.equal(inventories[name].total[metric].skipped, 0);
    }
  }
  for (const metric of ["lines", "statements", "branches", "functions"] as const) {
    const sumTotal =
      inventories.deno.total[metric].total +
      inventories.product.total[metric].total +
      inventories.rules.total[metric].total;
    const sumCovered =
      inventories.deno.total[metric].covered +
      inventories.product.total[metric].covered +
      inventories.rules.total[metric].covered;
    assert.equal(total[metric].total, sumTotal, `aggregate ${metric}.total`);
    assert.equal(total[metric].covered, sumCovered, `aggregate ${metric}.covered`);
    assert.equal(total[metric].pct, 100, `aggregate ${metric}.pct`);
  }
  assert.ok(existsSync(join(res.reportDir, "coverage-final.json")));
  assert.ok(existsSync(join(res.reportDir, "coverage-summary.json")));
  assert.ok(existsSync(join(res.reportDir, "lcov.info")));
  assert.equal(existsSync(join(res.reportDir, "v8")), false, "temp v8 directory must be cleaned up");

  // Incremental mode still executes overall coverage across all inventories (ADR 0014)
  const inc = repo.run(["--mode", "incremental"]);
  assert.equal(inc.status, 0, formatRunDiagnostic(inc));
  assert.equal(inc.receipt?.requestedMode, "incremental");
  assert.equal(inc.receipt?.execution, "full");
  assert.equal(inc.receipt?.cachedFiles, 0);
  assert.deepEqual(inc.receipt?.sources, [".archgate/adrs/DEMO-001.rules.ts", "lib/measured.ts", "src/calc.ts"]);
});

test("unified collector fails overall verdict with zero carried obligations whenever any single inventory is below 90%", async (t) => {
  await t.test("deno below 90% fails unified run", (t) => {
    const repo = createUnifiedRepo(t, {
      denoSource:
        "export function measured(v: number): number { return v > 0 ? v : -v; }\nexport function unused(a: boolean, b: boolean): number { return a ? (b ? 1 : 2) : 3; }\nconsole.log(measured(1), measured(-1));\n",
    });
    assertFloorFail(repo.run(), "deno");
  });

  await t.test("product below 90% (including unloaded src file) fails unified run", (t) => {
    const repo = createUnifiedRepo(t, {
      productExtra: {
        "src/unloaded.ts": "export function neverRun(flag: boolean): number {\n  return flag ? 1 : 2;\n}\n",
      },
    });
    assertFloorFail(repo.run(), "product");
  });

  await t.test("rules below 90% (including unloaded rule file) fails unified run", (t) => {
    const repo = createUnifiedRepo(t, {
      rulesExtra: {
        ".archgate/adrs/DEMO-002.rules.ts":
          'export function neverChecked(flag: boolean): string {\n  return flag ? "a" : "b";\n}\n',
      },
    });
    assertFloorFail(repo.run(), "rules");
  });
});

test("unified collector declares product n/a when no product sources exist and supports rules object, node key, and --only selector", async (t) => {
  await t.test("product is declared n/a when src/ has no files", (t) => {
    const repo = createCollectorRepo(t);
    const res = repo.run();
    assert.equal(res.status, 0, formatRunDiagnostic(res));
    const inv = res.receipt?.inventories as Record<string, { status?: string; files: number; total: unknown }>;
    assert.equal(inv.product?.status, "n/a", formatRunDiagnostic(res));
    assert.equal(inv.product?.files, 0);
    assert.equal(inv.product?.total, null);

    const onlyProd = repo.run(["--only", "product"]);
    assert.equal(onlyProd.status, 0, formatRunDiagnostic(onlyProd));
    assert.equal(onlyProd.receipt?.verdict, "pass", formatRunDiagnostic(onlyProd));
    const onlyInv = onlyProd.receipt?.inventories as Record<string, { status?: string; files: number; total: unknown }>;
    assert.equal(onlyInv.product?.status, "n/a", formatRunDiagnostic(onlyProd));
  });

  await t.test("rules object declaration and node inventory declaration both measure and enforce >=90%", (t) => {
    const objRepo = createUnifiedRepo(t, { rulesAsObject: true });
    const objRes = objRepo.run();
    assert.equal(objRes.status, 0, formatRunDiagnostic(objRes));
    const objInv = objRes.receipt?.inventories as Record<string, { files: number }>;
    assert.equal(objInv.rules?.files, 1);

    const nodeRepo = createUnifiedRepo(t, { useNodeKey: true });
    const nodeRes = nodeRepo.run();
    assert.equal(nodeRes.status, 0, formatRunDiagnostic(nodeRes));
    const nodeInv = nodeRes.receipt?.inventories as Record<string, { files: number }>;
    assert.equal(nodeInv.node?.files, 1);
  });

  await t.test("--only selects a single inventory while enforcing policy and scope guards", (t) => {
    const repo = createUnifiedRepo(t, {
      productExtra: {
        "src/unloaded.ts": "export function neverRun(flag: boolean): number { return flag ? 1 : 2; }\n",
      },
    });
    const denoOnly = repo.run(["--only", "deno"]);
    assert.equal(denoOnly.status, 0, formatRunDiagnostic(denoOnly));
    assert.equal(denoOnly.receipt?.selectedInventory, "deno");
    assert.deepEqual(Object.keys((denoOnly.receipt?.inventories as Record<string, unknown>) ?? {}), ["deno"]);

    const prodOnly = repo.run(["--only", "product"]);
    assert.equal(prodOnly.status, 1, formatRunDiagnostic(prodOnly));
    assert.equal(prodOnly.receipt?.verdict, "fail", formatRunDiagnostic(prodOnly));
    assert.match(prodOnly.output, /Coverage below 90%:.*\(product\)/u, formatRunDiagnostic(prodOnly));

    const rulesOnly = repo.run(["--only", "rules"]);
    assert.equal(rulesOnly.status, 0, formatRunDiagnostic(rulesOnly));
    assert.deepEqual(Object.keys((rulesOnly.receipt?.inventories as Record<string, unknown>) ?? {}), ["rules"]);

    const badOnly = repo.run(["--only", "bogus"]);
    assert.equal(badOnly.status, 1, formatRunDiagnostic(badOnly));
    assert.match(badOnly.output, /Usage: coverage\.ts/u, formatRunDiagnostic(badOnly));

    const undeclaredOnly = repo.run(["--only", "candidate"]);
    assert.equal(undeclaredOnly.status, 1, formatRunDiagnostic(undeclaredOnly));
    assert.match(
      undeclaredOnly.output,
      /Coverage policy does not declare inventory: candidate/u,
      formatRunDiagnostic(undeclaredOnly),
    );
  });
});

test("unified collector handles candidate present vs omitted cleanly and enforces candidate completeness and floors", async (t) => {
  await t.test(
    "present candidate inventory with test and program suites passes when >=90% and fails when <90%",
    (t) => {
      const passing = createCollectorRepo(t, {
        extraFiles: {
          ".scratch/cand/helper.ts": "export function cand(flag: boolean): number { return flag ? 1 : 2; }\n",
          ".scratch/cand/helper.test.ts":
            'import assert from "node:assert/strict";\nimport { existsSync } from "node:fs";\nimport { test } from "node:test";\nimport { cand } from "./helper.ts";\ntest("candidate helper", () => { assert.ok(existsSync(process.env.CAND_ENV_DIR ?? "")); assert.equal(cand(true), 1); assert.equal(cand(false), 2); });\n',
          ".scratch/cand/prog.mjs":
            'import assert from "node:assert/strict";\nimport { existsSync } from "node:fs";\nassert.ok(existsSync(process.argv[2]));\nconsole.log("ok");\n',
        },
        policyPatch(policy) {
          policy.candidate = {
            root: ".scratch/cand",
            patterns: [".scratch/cand/**/*.ts", ".scratch/cand/**/*.mjs"],
            members: [".scratch/cand/helper.ts", ".scratch/cand/prog.mjs"],
            suites: [
              {
                kind: "test",
                file: ".scratch/cand/helper.test.ts",
                pattern: "^candidate helper$",
                environment: { CAND_ENV_DIR: "env-dir" },
              },
              {
                kind: "program",
                file: ".scratch/cand/prog.mjs",
                fixtures: ["note.md"],
                arguments: ["{owned}/note.md"],
              },
            ],
          };
        },
      });
      const ok = passing.run();
      assert.equal(ok.status, 0, formatRunDiagnostic(ok));
      assert.equal(ok.receipt?.verdict, "pass", formatRunDiagnostic(ok));
      assert.deepEqual(ok.receipt?.carriedObligations, []);
      const inv = ok.receipt?.inventories as Record<string, { files: number }>;
      assert.equal(inv.candidate?.files, 2);
      assert.ok(ok.receipt?.candidateMeasurement, "expected candidateMeasurement");

      const failing = createCollectorRepo(t, {
        extraFiles: {
          ".scratch/cand/helper.ts":
            "export function cand(flag: boolean): number { return flag ? 1 : 2; }\nexport function missed(x: boolean): number { return x ? 3 : 4; }\n",
          ".scratch/cand/helper.test.ts":
            'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { cand } from "./helper.ts";\ntest("candidate helper", () => { assert.equal(cand(true), 1); });\n',
        },
        policyPatch(policy) {
          policy.candidate = {
            root: ".scratch/cand",
            patterns: [".scratch/cand/**/*.ts"],
            members: [".scratch/cand/helper.ts"],
            suites: [{ kind: "test", file: ".scratch/cand/helper.test.ts", pattern: "^candidate helper$" }],
          };
        },
      });
      const bad = failing.run();
      assert.equal(bad.status, 1, formatRunDiagnostic(bad));
      assert.equal(bad.receipt?.verdict, "fail", formatRunDiagnostic(bad));
      assert.deepEqual(bad.receipt?.carriedObligations, []);
      assert.match(bad.output, /Coverage below 90%:.*\(candidate\)/u, formatRunDiagnostic(bad));
    },
  );

  await t.test("incomplete, invalid, or failing candidate declarations fail closed", async (t) => {
    const missingRoot = createCollectorRepo(t, {
      policyPatch(p) {
        p.candidate = {
          root: ".scratch/absent",
          patterns: [".scratch/absent/**/*.ts"],
          members: [],
          suites: [],
        };
      },
    });
    const r1 = missingRoot.run();
    assert.equal(r1.status, 1, formatRunDiagnostic(r1));
    assert.match(r1.output, /Coverage candidate inventory is missing its declared root/u, formatRunDiagnostic(r1));
    assert.equal(r1.receipt, undefined);

    await assertPatchedFailCases(t, [
      [
        "invalid candidate schema",
        (p: Record<string, unknown>) => {
          p.candidate = "invalid";
        },
        {},
        /Coverage policy has invalid candidate inventory/u,
      ],
      [
        "missing candidate member",
        (p: Record<string, unknown>) => {
          p.candidate = {
            root: ".scratch/cand",
            patterns: [".scratch/cand/**/*.ts"],
            members: [".scratch/cand/absent.ts"],
            suites: [],
          };
        },
        { ".scratch/cand/keep.txt": "ok\n" },
        /Coverage candidate inventory is missing a declared member/u,
      ],
      [
        "candidate member outside scope",
        (p: Record<string, unknown>) => {
          p.candidate = {
            root: ".scratch/cand",
            patterns: [".scratch/cand/**/*.ts"],
            members: ["lib/measured.ts"],
            suites: [],
          };
        },
        { ".scratch/cand/keep.txt": "ok\n" },
        /Coverage candidate inventory member matches no declared scope/u,
      ],
      [
        "missing candidate suite file",
        (p: Record<string, unknown>) => {
          p.candidate = {
            root: ".scratch/cand",
            patterns: [".scratch/cand/**/*.ts"],
            members: [".scratch/cand/a.ts"],
            suites: [{ kind: "test", file: ".scratch/cand/missing.test.ts", pattern: "^x$" }],
          };
        },
        { ".scratch/cand/a.ts": "export const a = 1;\n" },
        /Coverage candidate measurement suite is missing/u,
      ],
      [
        "undeclared candidate file matching patterns",
        (p: Record<string, unknown>) => {
          p.candidate = {
            root: ".scratch/cand",
            patterns: [".scratch/cand/**/*.ts"],
            members: [],
            suites: [],
          };
        },
        { ".scratch/cand/extra.ts": "export const extra = 1;\n" },
        /Coverage candidate inventory does not match its manifest/u,
      ],
      [
        "runtime-reachable excluded file enlarges candidate manifest",
        (p: Record<string, unknown>) => {
          p.candidate = {
            root: ".scratch/cand",
            patterns: [".scratch/cand/**/*.ts"],
            members: [".scratch/cand/a.ts"],
            suites: [{ kind: "program", file: ".scratch/cand/a.ts" }],
          };
        },
        {
          ".scratch/cand/hidden.test.ts": "export const h = 1;\n",
          ".scratch/cand/a.ts": 'import { h } from "./hidden.test.ts";\nconsole.log(h);\n',
        },
        /Coverage candidate inventory does not match its manifest/u,
      ],
      [
        "candidate test suite missing pattern",
        (p: Record<string, unknown>) => {
          p.candidate = {
            root: ".scratch/cand",
            patterns: [".scratch/cand/**/*.ts"],
            members: [".scratch/cand/a.ts"],
            suites: [{ kind: "test", file: ".scratch/cand/a.test.ts" }],
          };
        },
        {
          ".scratch/cand/a.ts": "export const a = 1;\n",
          ".scratch/cand/a.test.ts": 'import { test } from "node:test";\ntest("x", () => {});\n',
        },
        /Coverage candidate measurement suite has no name pattern/u,
      ],
      [
        "candidate test suite fails",
        (p: Record<string, unknown>) => {
          p.candidate = {
            root: ".scratch/cand",
            patterns: [".scratch/cand/**/*.ts"],
            members: [".scratch/cand/a.ts"],
            suites: [{ kind: "test", file: ".scratch/cand/a.test.ts", pattern: "^nope$" }],
          };
        },
        {
          ".scratch/cand/a.ts": "export const a = 1;\n",
          ".scratch/cand/a.test.ts": 'import { test } from "node:test";\ntest("other", () => {});\n',
        },
        /Coverage candidate measurement failed: \.scratch\/cand\/a\.test\.ts \(status=0, signal=null, error\.code=null\)/u,
      ],
      [
        "candidate program suite fails with exit 3",
        (p: Record<string, unknown>) => {
          p.candidate = {
            root: ".scratch/cand",
            patterns: [".scratch/cand/**/*.mjs"],
            members: [".scratch/cand/fail.mjs"],
            suites: [{ kind: "program", file: ".scratch/cand/fail.mjs" }],
          };
        },
        { ".scratch/cand/fail.mjs": "process.exit(3);\n" },
        /Coverage candidate measurement failed: \.scratch\/cand\/fail\.mjs \(status=3, signal=null, error\.code=null\)/u,
      ],
    ]);
  });
});

test("unified collector validates optional inventory schemas, custom test globs, excluded reachability across scopes, and symlinked non-Deno sources", async (t) => {
  await t.test("absent product, custom deno.tests, ruleTests, and nodeTests all work cleanly", (t) => {
    const repo = createCollectorRepo(t, {
      extraFiles: {
        ".archgate/adrs/R1.rules.ts":
          'import { helper } from "./helper.test.ts";\nexport function check(f: boolean): number { return f ? helper() : 0; }\n',
        ".archgate/adrs/helper.test.ts": "export function helper(): number { return 1; }\n",
        ".superman/ci/r1.test.ts":
          'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { check } from "../../.archgate/adrs/R1.rules.ts";\ntest("r1", () => { assert.equal(check(true), 1); assert.equal(check(false), 0); });\n',
        ".superman/ci/mod.ts":
          'import { sub } from "./sub.test.ts";\nexport function run(f: boolean): number { return f ? sub() : 2; }\n',
        ".superman/ci/sub.test.ts": "export function sub(): number { return 3; }\n",
        ".superman/ci/mod.test.ts":
          'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { run } from "./mod.ts";\ntest("mod", () => { assert.equal(run(true), 3); assert.equal(run(false), 2); });\n',
      },
      policyPatch(policy) {
        delete policy.product;
        delete policy.tests;
        delete policy.testConcurrency;
        (policy.deno as Record<string, unknown>).tests = ["lib/tests/*.test.ts"];
        policy.rules = [".archgate/adrs/*.ts"];
        policy.ruleTests = [".superman/ci/r1.test.ts"];
        policy.node = [".superman/ci/*.ts"];
        policy.nodeTests = [".superman/ci/mod.test.ts"];
      },
    });
    const res = repo.run();
    assert.equal(res.status, 0, formatRunDiagnostic(res));
    const inv = res.receipt?.inventories as Record<string, { files: number }>;
    assert.equal(inv.deno?.files, 1);
    assert.equal(inv.rules?.files, 2);
    assert.equal(inv.node?.files, 2);
    assert.equal(inv.product, undefined);
  });

  await assertPatchedFailCases(t, [
    [
      "invalid product inventory schema",
      (p: Record<string, unknown>) => {
        p.product = "src/**/*.ts";
      },
      {},
      /Coverage policy has invalid product inventory/u,
    ],
    [
      "invalid rules array entry",
      (p: Record<string, unknown>) => {
        p.rules = [123];
      },
      {},
      /Coverage policy has invalid rules inventory/u,
    ],
    [
      "invalid rules object schema",
      (p: Record<string, unknown>) => {
        p.rules = { patterns: [".archgate/adrs/*.rules.ts"], tests: "bad" };
      },
      {},
      /Coverage policy has invalid rules inventory/u,
    ],
    [
      "node sources without process tests",
      (p: Record<string, unknown>) => {
        p.node = [".archgate/adrs/*.rules.ts"];
        p.tests = [];
      },
      { ".archgate/adrs/R1.rules.ts": "export const x = 1;\n" },
      /Coverage requires process tests for node/u,
    ],
    [
      "runtime-reachable excluded module inside deno scope",
      () => {},
      {
        "lib/helper.test.ts": "export const h = 1;\n",
        "lib/measured.ts": 'import { h } from "./helper.test.ts";\nconsole.log(h);\n',
      },
      /Coverage scope does not model runtime-reachable excluded module: lib\/helper\.test\.ts/u,
    ],
  ]);

  await t.test("symlinked product source file fails closed", (t) => {
    const repo = createCollectorRepo(t, {
      includeVitestConfig: true,
      extraFiles: {
        "docs/real.txt": "export const x = 1;\n",
        "test/x.test.ts": 'import { expect, test } from "vitest";\ntest("x", () => expect(1).toBe(1));\n',
      },
    });
    mkdirSync(join(repo.root, "src"), { recursive: true });
    symlinkSync("../docs/real.txt", join(repo.root, "src/alias.ts"));
    repo.git("add", "--all");
    repo.git("commit", "--quiet", "-m", "symlinked product source");
    const res = repo.run();
    assert.equal(res.status, 1, formatRunDiagnostic(res));
    assert.match(res.output, /Coverage source must be a regular file: src\/alias\.ts/u, formatRunDiagnostic(res));
    assert.equal(res.receipt, undefined);
  });
});

test("unified collector refuses unmodeled .mjs/.ts, Vitest/Node host failures, malformed/truncated coverage JSON, and cleans temp V8 dirs", async (t) => {
  await t.test("unmodeled tracked .mjs file fails closed", (t) => {
    const repo = createUnifiedRepo(t, {
      extraFiles: { "tools/stray.mjs": "export const stray = 1;\n" },
    });
    const res = repo.run();
    assert.equal(res.status, 1, formatRunDiagnostic(res));
    assert.match(res.output, /Coverage scope does not model source file: tools\/stray\.mjs/u, formatRunDiagnostic(res));
    assert.equal(res.receipt, undefined);
  });

  await t.test("product sources without tests fails closed", (t) => {
    const repo = createCollectorRepo(t, {
      includeVitestConfig: true,
      extraFiles: { "src/only.ts": "export const only = 1;\n" },
    });
    const res = repo.run();
    assert.equal(res.status, 1, formatRunDiagnostic(res));
    assert.match(res.output, /Coverage product source exists without tests/u, formatRunDiagnostic(res));
    assert.equal(res.receipt, undefined);
  });

  await t.test("rules sources without process tests fails closed", (t) => {
    const repo = createCollectorRepo(t, {
      extraFiles: { ".archgate/adrs/DEMO-001.rules.ts": "export const rule = 1;\n" },
      policyPatch(policy) {
        delete policy.node;
        policy.rules = [".archgate/adrs/*.rules.ts"];
        policy.tests = [];
      },
    });
    const res = repo.run();
    assert.equal(res.status, 1, formatRunDiagnostic(res));
    assert.match(res.output, /Coverage requires process tests for rules/u, formatRunDiagnostic(res));
    assert.equal(res.receipt, undefined);
  });

  await t.test("Vitest host non-zero exit fails closed without receipt", (t) => {
    const repo = createUnifiedRepo(t, {
      productTest: 'import { expect, test } from "vitest";\ntest("boom", () => expect(1).toBe(2));\n',
    });
    assertCollectorFail(repo.run(), /Coverage Vitest tests failed \(status=1, signal=null, error\.code=null\)/u);
  });

  await t.test("Node rules host non-zero exit fails closed without receipt and cleans temp Node V8 dir", (t) => {
    const markerDir = realpathSync(mkdtempSync(join(tmpdir(), "superman-node-v8-cleanup-")));
    t.after(() => rmSync(markerDir, { recursive: true, force: true }));
    const nodeV8Marker = join(markerDir, "node-v8.txt");
    const repo = createUnifiedRepo(t, {
      rulesTest: `import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";
test("records NODE_V8_COVERAGE and fails", () => {
  assert.ok(process.env.NODE_V8_COVERAGE);
  writeFileSync(${JSON.stringify(nodeV8Marker)}, process.env.NODE_V8_COVERAGE);
  assert.fail("rules boom");
});
`,
    });
    assertCollectorFail(repo.run(), /Coverage Node process tests failed \(status=1, signal=null, error\.code=null\)/u);
    const recordedNodeV8 = readFileSync(nodeV8Marker, "utf8").trim();
    assert.equal(existsSync(recordedNodeV8), false, `leaked temp NODE_V8_COVERAGE dir: ${recordedNodeV8}`);
  });

  await t.test("truncated/malformed Node V8 coverage JSON fails closed without receipt", (t) => {
    const repo = createUnifiedRepo(t, {
      rulesTest: `import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { evaluateRule } from "../../.archgate/adrs/DEMO-001.rules.ts";
test("writes truncated V8 JSON", () => {
  assert.equal(evaluateRule(true), "allow");
  assert.equal(evaluateRule(false), "deny");
  writeFileSync(join(process.env.NODE_V8_COVERAGE ?? "", "truncated.json"), '{"result": [');
});
`,
    });
    assertCollectorFail(repo.run(), /Coverage conversion host failed \(status=1, signal=null, error\.code=null\)/u);
  });

  await t.test("truncated/malformed Deno V8 coverage JSON fails closed without receipt", (t) => {
    const repo = createCollectorRepo(t, {
      testBody: `
  const fs = await import("node:fs");
  const path = await import("node:path");
  assert.ok(process.env.DENO_COVERAGE_DIR);
  fs.writeFileSync(path.join(process.env.DENO_COVERAGE_DIR, "truncated.json"), '{"scriptId":');
`,
    });
    assertCollectorFail(repo.run(), /Coverage conversion host failed \(status=1, signal=null, error\.code=null\)/u);
  });

  await t.test("malformed/invalid Vitest config refusing coverage fails closed", (t) => {
    const repo = createUnifiedRepo(t, {
      extraFiles: {
        "vitest.config.ts": 'throw new Error("corrupt vitest config");\n',
      },
    });
    assertCollectorFail(repo.run(), /Coverage Vitest tests failed \(status=1, signal=null, error\.code=null\)/u);
  });
});

test("repository coverage policy retires candidate inventory and models historical Gate 1 probe scripts as reviewed exclusions", (t) => {
  const policy = JSON.parse(readFileSync(join(repository, ".superman/ci/coverage.json"), "utf8")) as {
    candidate?: unknown;
    deno?: unknown;
    product?: unknown;
    node?: unknown;
    exclude: string[];
  };
  assert.equal(policy.candidate, undefined, "candidate inventory must be retired from coverage.json");
  assert.ok(policy.deno, "deno inventory must remain active");
  assert.ok(policy.product, "product inventory must remain active");
  assert.ok(policy.node, "node inventory must remain active");
  const historicalProbes = [
    ".scratch/superman-v0/deno-checker.manifest.ts",
    ".scratch/superman-v0/deno-coverage-independent.ts",
    ".scratch/superman-v0/deno-coverage-measurement.ts",
    ".scratch/superman-v0/gate1-loop-check.mjs",
  ];
  for (const probe of historicalProbes) {
    assert.equal(policy.exclude.includes(probe), true, `missing reviewed exclusion: ${probe}`);
  }
  assert.equal(
    existsSync(join(repository, ".superman/ci/node-hosted-candidate-measurement-host.ts")),
    false,
    "node-hosted-candidate-measurement-host.ts must be deleted",
  );
  const repo = createCollectorRepo(t, {
    extraFiles: Object.fromEntries(historicalProbes.map((file) => [file, "export const historical = true;\n"])),
  });
  const res = repo.run();
  assert.equal(res.status, 0, formatRunDiagnostic(res));
  assert.equal(res.receipt?.verdict, "pass", formatRunDiagnostic(res));
  assert.deepEqual(res.receipt?.carriedObligations, []);
});

test("collector child failures report signal and spawn error.code diagnostics", (t) => {
  const repo = createCollectorRepo(t);
  const node = JSON.stringify(realpathSync(process.execPath));
  const signalPath = coverageShimPath(
    t,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then exec ${node} "$@"; fi\nkill -9 $$\n`,
  );
  const signaled = repo.run([], { PATH: signalPath });
  assert.equal(signaled.status, 1, formatRunDiagnostic(signaled));
  assert.equal(signaled.receipt, undefined, formatRunDiagnostic(signaled));
  assert.match(
    signaled.output,
    /Coverage process tests failed \(status=null, signal=SIGKILL, error\.code=null\)/u,
    formatRunDiagnostic(signaled),
  );

  const missingPath = coverageShimPath(
    t,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then\n  /bin/rm -f "$0"\n  exec ${node} "$@"\nfi\nexec ${node} "$@"\n`,
  );
  const missing = repo.run([], { PATH: missingPath });
  assert.equal(missing.status, 1, formatRunDiagnostic(missing));
  assert.equal(missing.receipt, undefined, formatRunDiagnostic(missing));
  assert.match(
    missing.output,
    /Coverage process tests failed \(status=null, signal=null, error\.code=ENOENT\)/u,
    formatRunDiagnostic(missing),
  );
});

test("coverage test-process timeout is configurable and distinct from coverage failure", (t) => {
  const repo = createCollectorRepo(t, {
    testBody: `await new Promise((resolve) => setTimeout(resolve, 5_000));`,
  });
  const result = repo.run([], { COVERAGE_TEST_TIMEOUT_MS: "1000" });
  assert.equal(result.status, 2, formatRunDiagnostic(result));
  assert.equal(result.receipt, undefined, formatRunDiagnostic(result));
  assert.match(result.output, /Coverage test-process timeout:.*error\.code=ETIMEDOUT/u, formatRunDiagnostic(result));
  assert.doesNotMatch(result.output, /Coverage below 90%/u, formatRunDiagnostic(result));
});

test("coverage test-process timeout rejects invalid configuration", (t) => {
  const repo = createCollectorRepo(t);
  const result = repo.run([], { COVERAGE_TEST_TIMEOUT_MS: "0" });
  assert.equal(result.status, 2, formatRunDiagnostic(result));
  assert.equal(result.receipt, undefined, formatRunDiagnostic(result));
  assert.match(result.output, /COVERAGE_TEST_TIMEOUT_MS must be a positive safe integer/u, formatRunDiagnostic(result));
});

test("collector runner preserves child signal and spawn error.code fields", (t) => {
  const repo = createCollectorRepo(t);
  const signalBinary = join(repo.root, ".git/deno-signal");
  writeFileSync(signalBinary, "#!/bin/sh\nkill -9 $$\n", { mode: 0o755 });
  assertRunnerFailureFields(
    (binary) => withDenoBinary(binary, () => repo.run()),
    signalBinary,
    join(repo.root, ".git/deno-missing"),
  );
});
