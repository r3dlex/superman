// Process suite exercising operational validation, staged G5, report integrity,
// reviewed dispositions, critical campaign faults, timeout replays, and baseline
// preflight branches in `.superman/deno-bootstrap/quality.ts`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixture, fixtureEnvironment, forgeRunEnv, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";
import type { introducedSurvivors } from "../quality.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const denoRoot = realpathSync(join(repository, ".superman/deno-bootstrap"));
const qualityUrl = pathToFileURL(join(denoRoot, "quality.ts")).href;
const isolated = fixtureEnvironment();

function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

function qualityFixture(
  t: TestContext,
  files: Record<string, string>,
  options: {
    branch?: string;
    mutationPolicy?: Record<string, unknown>;
    extraPolicies?: Record<string, string>;
    registerExtraPolicies?: boolean;
  } = {},
) {
  const branch = options.branch ?? "ticket/demo-01";
  const repo = fixture(t, branch);
  for (const file of [".jscpd.json", "stryker.config.json", "vitest.config.stryker.ts", "pnpm-lock.yaml", ".npmrc"])
    repo.write(file, readFileSync(join(repository, file), "utf8"));
  const config = JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
  config.policyInputs.push(
    ".jscpd.json",
    "stryker.config.json",
    "vitest.config.stryker.ts",
    ...(options.registerExtraPolicies === false ? [] : Object.keys(options.extraPolicies ?? {})),
  );
  config.quality = {
    duplication: { corpus: "src/**/*.ts", minTokens: 50, minLines: 5 },
    mutation: { scope: ["src/**/*.ts", "!**/*.test.ts"], ...(options.mutationPolicy ?? {}) },
  };
  repo.write(".superman/ci/bootstrap.json", JSON.stringify(config));
  for (const [file, content] of Object.entries(options.extraPolicies ?? {})) repo.write(file, content);
  const pkg = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"));
  repo.write(
    "package.json",
    JSON.stringify({
      name: "quality-branches-fixture",
      type: "module",
      packageManager: pkg.packageManager,
      engines: pkg.engines,
      devDependencies: pkg.devDependencies,
    }),
  );
  repo.write(".gitignore", "node_modules\n.tools/\n.superman-ci/\n.stryker-tmp/\nstryker-setup-*.js\n");
  rmSync(join(repo.root, "src/value.ts"));
  if (branch.startsWith("spec/")) {
    for (const [file, content] of Object.entries(files)) repo.write(file, content);
    repo.commit();
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  } else {
    repo.commit();
    repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
    for (const [file, content] of Object.entries(files)) repo.write(file, content);
    repo.commit();
  }
  return repo;
}

function runQualityDriver(
  t: TestContext,
  cwd: string,
  scriptBody: string,
  extraEnv: Record<string, string | undefined> = {},
): Record<string, unknown> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-qb-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const driver = join(dir, "driver.ts");
  writeFileSync(
    driver,
    `import { introducedSurvivors, qualityGate } from ${JSON.stringify(qualityUrl)};
const run = async (fn: () => Promise<unknown>) => {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
};
const out: Record<string, unknown> = {};
${scriptBody}
console.log(JSON.stringify(out));
`,
  );
  const res = runOwned(explicitDeno(), ["run", ...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS, driver], {
    cwd,
    env: {
      ...isolated,
      PATH: `${join(cwd, ".tools")}${delimiter}${isolated.PATH}`,
      NODE_TEST_CONTEXT: undefined,
      SUPERMAN_DENO_BIN: explicitDeno(),
      ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
      ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
      ...extraEnv,
    },
    encoding: "utf8",
    shell: false,
    timeout: 180_000,
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  const lines = res.stdout.trim().split("\n");
  return JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
}

function writeFakePnpm(repo: { root: string }, body: string): void {
  const path = join(repo.root, ".tools/pnpm");
  rmSync(path, { force: true });
  writeFileSync(
    path,
    `#!${process.execPath}
import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args.join(" ") === "--version") { console.log("12.16.1"); process.exit(0); }
${body}
`,
    { mode: 0o755 },
  );
}

test("Deno qualityGate staged G5 handles empty scope, belowCloneFloor, introduced clones, preexisting clones, and refusals", (t) => {
  const dupBody = Array.from({ length: 12 }, (_, i) => `  const v${i} = input * ${i + 2} + ${i + 1};`).join("\n");
  const dupFile = `export function calc(input: number): number {\n${dupBody}\n  return v0 + v1 + v2 + v3 + v4 + v5 + v6 + v7 + v8 + v9 + v10 + v11;\n}\n`;

  const repo = qualityFixture(t, {});
  const baseSha = repo.git("rev-parse", "origin/main").trim();

  // Stage a tiny file below clone floors (new file not on base -> exercises belowCloneFloor + no baseSnapshot)
  repo.write("src/tiny.ts", "export const tiny = 1;\n");
  repo.git("add", "src/tiny.ts");
  const headSmall = repo.commit();

  // Create a second commit introducing duplicates on top of baseSha
  repo.write("src/dup1.ts", dupFile);
  repo.write("src/dup2.ts", dupFile);
  const headDup = repo.commit();

  // Stage-only run where dup1 & dup2 are already on base -> preexisting clone passes
  const out = runQualityDriver(
    t,
    repo.root,
    `const env = Deno.env.toObject();
out.badGate = await run(() => qualityGate("G9", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSmall)}, env));
out.stagedG6 = await run(() => qualityGate("G6", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSmall)}, env, { scope: "staged", changedFiles: ["src/tiny.ts"] }));
out.stagedEmpty = await run(() => qualityGate("G5", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSmall)}, env, { scope: "staged", changedFiles: ["README.md"] }));
out.stagedTiny = await run(() => qualityGate("G5", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSmall)}, env, { scope: "staged", changedFiles: ["src/tiny.ts"] }));
out.stagedIntro = await run(() => qualityGate("G5", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headDup)}, env, { scope: "staged", changedFiles: ["src/dup1.ts", "src/dup2.ts"] }));
out.stagedPre = await run(() => qualityGate("G5", ${JSON.stringify(repo.root)}, ${JSON.stringify(headDup)}, ${JSON.stringify(headDup)}, env, { scope: "staged", changedFiles: ["src/dup1.ts", "src/dup2.ts"] }));
`,
  );

  assert.match(String((out.badGate as { error?: string }).error), /Unsupported quality gate G9/u);
  assert.match(String((out.stagedG6 as { error?: string }).error), /staged scope declares no form/u);
  assert.equal((out.stagedEmpty as { value?: { status?: string } }).value?.status, "n/a");
  const tinyVal = (
    out.stagedTiny as { ok: boolean; value?: { status: string; evidence?: { belowCloneFloor?: unknown[] } } }
  ).value;
  assert.equal(tinyVal?.status, "pass");
  assert.ok((tinyVal?.evidence?.belowCloneFloor?.length ?? 0) > 0, "expected belowCloneFloor evidence");
  assert.match(String((out.stagedIntro as { error?: string }).error), /introduce 1 duplicate clone\(s\)/u);
  const preVal = (
    out.stagedPre as { ok: boolean; value?: { status: string; evidence?: { preexistingClones?: number } } }
  ).value;
  assert.equal(preVal?.status, "pass");
  assert.equal(preVal?.evidence?.preexistingClones, 1);
});

test("Deno qualityGate jscpd report integrity refuses missing, malformed, clipped, external-clone, and below-floor mismatches", (t) => {
  const bigBody = Array.from({ length: 14 }, (_, i) => `  const k${i} = n * ${i + 3} + ${i};`).join("\n");
  const bigSrc = `export function f(n: number): number {\n${bigBody}\n  return k0 + k1 + k2 + k3 + k4 + k5 + k6 + k7 + k8 + k9 + k10 + k11 + k12 + k13;\n}\n`;
  const repo = qualityFixture(t, { "src/a.ts": bigSrc });
  const baseSha = repo.git("rev-parse", "origin/main").trim();
  const headSha = repo.git("rev-parse", "HEAD").trim();

  const stateFile = join(repo.root, ".git/jscpd-case.json");
  writeFakePnpm(
    repo,
    `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
if (args[1] === "jscpd" && args.includes("--version")) {
  console.log(cfg.version ?? "jscpd 5.4.2");
  process.exit(0);
}
if (args[1] === "jscpd") {
  const outIdx = args.indexOf("--output");
  const outDir = outIdx >= 0 ? args[outIdx + 1] : ".superman-ci/duplication";
  fs.mkdirSync(outDir, { recursive: true });
  if (args.includes("--complexity") && cfg.complexity !== undefined) {
    const complex = structuredClone(cfg.complexity);
    if (complex?.summary?.files) {
      for (const f of complex.summary.files) {
        if (typeof f.path === "string" && f.path.startsWith("$CWD/")) {
          f.path = path.join(fs.realpathSync(process.cwd()), f.path.slice(5));
        }
      }
    }
    fs.writeFileSync(path.join(outDir, "jscpd-complexity.json"), JSON.stringify(complex));
  } else if (cfg.rawReport !== undefined) {
    fs.writeFileSync(path.join(outDir, "jscpd-report.json"), cfg.rawReport);
  } else if (cfg.report !== undefined) {
    fs.writeFileSync(path.join(outDir, "jscpd-report.json"), JSON.stringify(cfg.report));
  }
  process.exit(0);
}
process.exit(1);`,
  );

  const validTotal = {
    clones: 0,
    duplicatedLines: 0,
    duplicatedTokens: 0,
    lines: 17,
    newClones: 0,
    newDuplicatedLines: 0,
    sources: 1,
    tokens: 120,
    percentage: 0,
    percentageTokens: 0,
  };
  const baseReport = (overrides: Record<string, unknown> = {}) => ({
    duplicates: [],
    statistics: {
      detectionDate: new Date().toISOString(),
      formats: { typescript: validTotal },
      total: validTotal,
    },
    ...overrides,
  });

  const cases: [string, Record<string, unknown>, RegExp][] = [
    ["badVersion", { version: "jscpd 0.0.0" }, /jscpd executable pin mismatch/u],
    ["missingReport", {}, /missing jscpd report/u],
    ["badJson", { rawReport: "{broken" }, /invalid jscpd report JSON/u],
    [
      "badSchema",
      { report: { duplicates: [], statistics: { detectionDate: "not-a-date", formats: {}, total: {} } } },
      /unknown jscpd reporter schema/u,
    ],
    [
      "clippedPct",
      {
        report: {
          duplicates: [],
          statistics: {
            detectionDate: new Date().toISOString(),
            formats: { typescript: { ...validTotal, duplicatedLines: 10, percentage: 1 } },
            total: { ...validTotal, duplicatedLines: 10, percentage: 1 },
          },
        },
      },
      /clipped duplication percentage/u,
    ],
    [
      "badCounters",
      {
        report: {
          duplicates: [],
          statistics: {
            detectionDate: new Date().toISOString(),
            formats: { typescript: { ...validTotal, newClones: 1 } },
            total: { ...validTotal, newClones: 1 },
          },
        },
      },
      /invalid or ambiguous jscpd report counters/u,
    ],
    [
      "badClone",
      {
        report: baseReport({
          duplicates: [
            {
              format: "typescript",
              lines: 6,
              tokens: 60,
              fragment: "x",
              isNew: false,
              kind: "exact",
              firstFile: {
                name: "src/outside.ts",
                start: 1,
                end: 6,
                startLoc: { line: 1, column: 1, position: 0 },
                endLoc: { line: 6, column: 1, position: 10 },
              },
              secondFile: {
                name: "src/a.ts",
                start: 1,
                end: 6,
                startLoc: { line: 1, column: 1, position: 0 },
                endLoc: { line: 6, column: 1, position: 10 },
              },
            },
          ],
          statistics: {
            detectionDate: new Date().toISOString(),
            formats: { typescript: { ...validTotal, clones: 1 } },
            total: { ...validTotal, clones: 1 },
          },
        }),
      },
      /invalid jscpd clone file identity/u,
    ],
    [
      "badControlSchema",
      {
        report: {
          duplicates: [],
          statistics: {
            detectionDate: new Date().toISOString(),
            formats: {},
            total: { ...validTotal, sources: 0, lines: 0, tokens: 0 },
          },
        },
        complexity: { summary: { by: "wrong", files: [], folders: [], totalFiles: 0, totalFolders: 0 } },
      },
      /unknown jscpd control count schema/u,
    ],
    [
      "missingControlFile",
      {
        report: {
          duplicates: [],
          statistics: {
            detectionDate: new Date().toISOString(),
            formats: {},
            total: { ...validTotal, sources: 0, lines: 0, tokens: 0 },
          },
        },
        complexity: { summary: { by: "complexity", files: [], folders: [], totalFiles: 0, totalFolders: 0 } },
      },
      /control count does not list src\/a\.ts/u,
    ],
    [
      "belowFloorSourceMismatch",
      {
        report: {
          duplicates: [],
          statistics: {
            detectionDate: new Date().toISOString(),
            formats: {},
            total: { ...validTotal, sources: 0, lines: 0, tokens: 0 },
          },
        },
        complexity: {
          summary: {
            by: "complexity",
            files: [
              {
                bytes: 200,
                complexity: 1,
                duplicatedLines: 0,
                duplicatedTokens: 0,
                format: "typescript",
                lines: 17,
                path: "$CWD/src/a.ts",
                tokens: 120,
              },
            ],
            folders: [],
            totalFiles: 1,
            totalFolders: 0,
          },
        },
      },
      /incomplete jscpd corpus counters/u,
    ],
  ];

  const out = runQualityDriver(
    t,
    repo.root,
    `import { writeFileSync } from "node:fs";
const env = Deno.env.toObject();
const cases = ${JSON.stringify(cases.map(([name, cfg]) => [name, cfg]))};
for (const [name, cfg] of cases) {
  writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(cfg));
  out[name] = await run(() => qualityGate("G5", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSha)}, env));
}
`,
    { HEAD_REF: "ticket/demo-01" },
  );

  for (const [name, , expected] of cases) {
    const entry = out[name] as { ok: boolean; error?: string };
    assert.equal(entry.ok, false, `${name} unexpectedly passed`);
    assert.match(entry.error ?? "", expected, name);
  }
});

test("Deno qualityGate preflight validates critical cases, policyInputs, tsconfig references, baselines, campaigns, and dispositions", (t) => {
  // 1. Empty scope with valid critical case executing fresh
  const emptyCrit = qualityFixture(
    t,
    {},
    {
      mutationPolicy: {
        critical: [{ id: "crit-empty", module: "src/absent.ts", case: "test/c.test.ts", runner: "vitest" }],
      },
    },
  );
  emptyCrit.write("src/absent.ts", "export const x = 1;\n");
  emptyCrit.write("test/c.test.ts", "export {};\n");
  emptyCrit.write("tsconfig.json", JSON.stringify({ references: [{ path: "./sub.json" }] }));
  emptyCrit.write("sub.json", "{}\n");
  const cfgEc = JSON.parse(readFileSync(join(emptyCrit.root, ".superman/ci/bootstrap.json"), "utf8"));
  cfgEc.quality.mutation.scope = ["only-empty/**/*.ts"];
  cfgEc.policyInputs.push("sub.json");
  emptyCrit.write(".superman/ci/bootstrap.json", JSON.stringify(cfgEc));
  emptyCrit.commit();
  writeFakePnpm(emptyCrit, 'if (args[1] === "vitest") { process.exit(0); } process.exit(1);');

  const ecBase = emptyCrit.git("rev-parse", "origin/main").trim();
  const ecHead = emptyCrit.git("rev-parse", "HEAD").trim();

  // 2. Repo with source for preflight schema checks
  const preRepo = qualityFixture(t, { "src/a.ts": "export const a = 1;\n" });
  const preBase = preRepo.git("rev-parse", "origin/main").trim();

  const makeHead = (mutate: () => void): string => {
    preRepo.git("reset", "--hard", "origin/main");
    preRepo.write("src/a.ts", "export const a = 1;\n");
    mutate();
    return preRepo.commit();
  };

  const heads: Record<string, string> = {};
  heads.badSelection = makeHead(() => {
    const c = JSON.parse(readFileSync(join(preRepo.root, ".superman/ci/bootstrap.json"), "utf8"));
    c.quality.mutation.pullRequestSelection = "bogus";
    preRepo.write(".superman/ci/bootstrap.json", JSON.stringify(c));
  });
  heads.badBudget = makeHead(() => {
    const c = JSON.parse(readFileSync(join(preRepo.root, ".superman/ci/bootstrap.json"), "utf8"));
    c.quality.mutation.pullRequestSelection = "changed-hunks";
    c.quality.mutation.budget = 0;
    preRepo.write(".superman/ci/bootstrap.json", JSON.stringify(c));
  });
  heads.badCritArray = makeHead(() => {
    const c = JSON.parse(readFileSync(join(preRepo.root, ".superman/ci/bootstrap.json"), "utf8"));
    c.quality.mutation.critical = "nope";
    preRepo.write(".superman/ci/bootstrap.json", JSON.stringify(c));
  });
  heads.badCritEntry = makeHead(() => {
    const c = JSON.parse(readFileSync(join(preRepo.root, ".superman/ci/bootstrap.json"), "utf8"));
    c.quality.mutation.critical = [null];
    preRepo.write(".superman/ci/bootstrap.json", JSON.stringify(c));
  });
  heads.badCritRunner = makeHead(() => {
    const c = JSON.parse(readFileSync(join(preRepo.root, ".superman/ci/bootstrap.json"), "utf8"));
    c.quality.mutation.critical = [{ id: "c1", module: "src/a.ts", case: "test/c.test.ts", runner: "jest" }];
    preRepo.write(".superman/ci/bootstrap.json", JSON.stringify(c));
  });
  heads.missingCritFiles = makeHead(() => {
    const c = JSON.parse(readFileSync(join(preRepo.root, ".superman/ci/bootstrap.json"), "utf8"));
    c.quality.mutation.critical = [{ id: "c1", module: "src/a.ts", case: "test/missing.test.ts", runner: "vitest" }];
    preRepo.write(".superman/ci/bootstrap.json", JSON.stringify(c));
  });
  heads.badPolicyPath = makeHead(() => {
    const c = JSON.parse(readFileSync(join(preRepo.root, ".superman/ci/bootstrap.json"), "utf8"));
    c.policyInputs.push("../escape.json");
    preRepo.write(".superman/ci/bootstrap.json", JSON.stringify(c));
  });
  heads.missingPolicy = makeHead(() => {
    const c = JSON.parse(readFileSync(join(preRepo.root, ".superman/ci/bootstrap.json"), "utf8"));
    c.policyInputs.push("missing.json");
    preRepo.write(".superman/ci/bootstrap.json", JSON.stringify(c));
  });
  heads.badRefs = makeHead(() => {
    preRepo.write("tsconfig.json", JSON.stringify({ references: "nope" }));
  });
  heads.unlistedRef = makeHead(() => {
    preRepo.write("tsconfig.json", JSON.stringify({ references: [{ path: "other.json" }] }));
  });
  heads.dynamicPolicy = makeHead(() => {
    preRepo.write("vitest.config.ts", 'import { readFileSync } from "node:fs"; export default readFileSync("x");\n');
  });
  heads.ordinaryInit = makeHead(() => {
    preRepo.write(
      "superman.ratchet.json",
      JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: "a".repeat(64) }),
    );
  });
  heads.badRatchet = makeHead(() => {
    preRepo.write(
      "superman.ratchet.json",
      JSON.stringify({ jscpdPct: -1, mutationScore: 100, qualityInputsHash: "bad" }),
    );
  });
  heads.unregCampaign = makeHead(() => {
    preRepo.write(".superman/ci/critical-campaign.json", JSON.stringify({ version: 1, root: "src", groups: [] }));
  });
  heads.badCampaign = makeHead(() => {
    const c = JSON.parse(readFileSync(join(preRepo.root, ".superman/ci/bootstrap.json"), "utf8"));
    c.policyInputs.push(".superman/ci/critical-campaign.json");
    preRepo.write(".superman/ci/bootstrap.json", JSON.stringify(c));
    preRepo.write(".superman/ci/critical-campaign.json", JSON.stringify({ version: 2, root: "src", groups: [] }));
  });
  heads.badCampaignGroup = makeHead(() => {
    const c = JSON.parse(readFileSync(join(preRepo.root, ".superman/ci/bootstrap.json"), "utf8"));
    c.policyInputs.push(".superman/ci/critical-campaign.json");
    preRepo.write(".superman/ci/bootstrap.json", JSON.stringify(c));
    preRepo.write(
      ".superman/ci/critical-campaign.json",
      JSON.stringify({
        version: 1,
        root: "src",
        groups: [{ id: "g", case: "t", name: "n", platform: "p", spans: [] }],
      }),
    );
  });
  heads.badDispositions = makeHead(() => {
    const c = JSON.parse(readFileSync(join(preRepo.root, ".superman/ci/bootstrap.json"), "utf8"));
    c.policyInputs.push(".superman/ci/mutation-dispositions.json");
    preRepo.write(".superman/ci/bootstrap.json", JSON.stringify(c));
    preRepo.write(".superman/ci/mutation-dispositions.json", JSON.stringify({ version: 2, dispositions: [] }));
  });
  heads.badDispositionRec = makeHead(() => {
    const c = JSON.parse(readFileSync(join(preRepo.root, ".superman/ci/bootstrap.json"), "utf8"));
    c.policyInputs.push(".superman/ci/mutation-dispositions.json");
    preRepo.write(".superman/ci/bootstrap.json", JSON.stringify(c));
    preRepo.write(
      ".superman/ci/mutation-dispositions.json",
      JSON.stringify({
        version: 1,
        dispositions: [
          {
            identity: "id1",
            file: "src/a.ts",
            kind: "equivalent",
            status: "Timeout",
            behaviour: "b",
            domain: "d",
            argument: "a",
            evidence: "e",
            approved: "2026-12-06",
            assumptions: [],
          },
        ],
      }),
    );
  });

  // Reset working tree on preRepo to matching bootstrap.json for each commit by running with checkout of each sha
  const out = runQualityDriver(
    t,
    emptyCrit.root,
    `const env = Deno.env.toObject();
out.introduced = introducedSurvivors([{ identity: "k1" }, {}], [{ identity: "k1", file: "a.ts" }, { identity: "k2", file: "a.ts" }, {}]);
out.emptyCrit = await run(() => qualityGate("G6", ${JSON.stringify(emptyCrit.root)}, ${JSON.stringify(ecBase)}, ${JSON.stringify(ecHead)}, env));
out.badSlow = await run(() => qualityGate("G5", ${JSON.stringify(emptyCrit.root)}, ${JSON.stringify(ecBase)}, ${JSON.stringify(ecHead)}, env, { scope: "full", changedFiles: [], mutation: "pull-request", slowLane: true }));
const preRoot = ${JSON.stringify(preRepo.root)};
const preBase = ${JSON.stringify(preBase)};
const heads = ${JSON.stringify(heads)};
const execUrl = ${JSON.stringify(pathToFileURL(join(denoRoot, "exec.ts")).href)};
const { execFileSync: runGit } = await import(execUrl);
const runHead = async (name: string, branch = "ticket/demo-01") => {
  runGit("git", ["checkout", "--quiet", "--force", heads[name]], { cwd: preRoot, encoding: "utf8", shell: false });
  Deno.env.set("HEAD_REF", branch);
  out[name] = await run(() => qualityGate("G6", preRoot, preBase, heads[name], { ...env, HEAD_REF: branch }));
};
for (const name of Object.keys(heads)) {
  await runHead(name, name === "badRatchet" ? "spec/ratchet" : "ticket/demo-01");
}
`,
    { HEAD_REF: "ticket/demo-01" },
  );

  assert.equal((out.introduced as ReturnType<typeof introducedSurvivors>).length, 1);
  assert.equal((out.emptyCrit as { value?: { status?: string } }).value?.status, "n/a");
  assert.match(
    String((out.emptyCrit as { value?: { reason?: string } }).value?.reason),
    /declared critical cases executed fresh/u,
  );
  assert.match(String((out.badSlow as { error?: string }).error), /slow lane is the changed-hunks/u);
  assert.match(String((out.badSelection as { error?: string }).error), /unknown pull-request mutation selection/u);
  assert.match(String((out.badBudget as { error?: string }).error), /needs a declared positive integer/u);
  assert.match(String((out.badCritArray as { error?: string }).error), /invalid declared critical cases/u);
  assert.match(String((out.badCritEntry as { error?: string }).error), /invalid declared critical case/u);
  assert.match(String((out.badCritRunner as { error?: string }).error), /must declare its runner/u);
  assert.match(String((out.missingCritFiles as { error?: string }).error), /missing critical case/u);
  assert.match(String((out.badPolicyPath as { error?: string }).error), /invalid reviewed quality policy/u);
  assert.match(String((out.missingPolicy as { error?: string }).error), /quality policy input is missing/u);
  assert.match(String((out.badRefs as { error?: string }).error), /unmodeled quality policy input/u);
  assert.match(String((out.unlistedRef as { error?: string }).error), /unmodeled quality policy input/u);
  assert.match(String((out.dynamicPolicy as { error?: string }).error), /unmodeled quality policy input/u);
  assert.match(String((out.ordinaryInit as { error?: string }).error), /ordinary work cannot initialize the baseline/u);
  assert.match(String((out.badRatchet as { error?: string }).error), /invalid reviewed superman\.ratchet\.json/u);
  assert.match(String((out.unregCampaign as { error?: string }).error), /not a declared quality policy input/u);
  assert.match(String((out.badCampaign as { error?: string }).error), /invalid reviewed .*critical-campaign/u);
  assert.match(
    String((out.badCampaignGroup as { error?: string }).error),
    /invalid reviewed .*critical-campaign.*group/u,
  );
  assert.match(String((out.badDispositions as { error?: string }).error), /invalid reviewed .*mutation-dispositions/u);
  assert.match(String((out.badDispositionRec as { error?: string }).error), /invalid reviewed disposition/u);
});

test("Deno qualityGate validates Stryker reports, named faults, dispositions, timeout replays, and baseline refresh integrity", (t) => {
  const srcText = "export function f(x: number) { return x > 0 ? x > 0 : false; }\n";
  const srcHash = createHash("sha256").update(srcText).digest("hex");
  const pkg = JSON.parse(readFileSync(join(repository, "package.json"), "utf8"));
  const strykerVer =
    pkg.devDependencies.stryker ??
    JSON.parse(readFileSync(join(repository, ".superman/ci/bootstrap.json"), "utf8")).tools.stryker;
  const tsVer = JSON.parse(readFileSync(join(repository, ".superman/ci/bootstrap.json"), "utf8")).tools.typescript;
  const vitestVer = JSON.parse(readFileSync(join(repository, ".superman/ci/bootstrap.json"), "utf8")).tools.vitest;
  const excludedMutations =
    JSON.parse(readFileSync(join(repository, "stryker.config.json"), "utf8")).mutator?.excludedMutations ?? [];

  const repo = qualityFixture(t, { "src/a.ts": srcText, "test/a.test.ts": "export {};\n" });
  const baseSha = repo.git("rev-parse", "origin/main").trim();
  const headSha = repo.git("rev-parse", "HEAD").trim();

  // Compute exact mutant identity for the second `x > 0` (at offset 46 in function `export function f...` starting at 0)
  const unitDigest = createHash("sha256").update(srcText.trimEnd()).digest("hex");
  const mutantId2 = `ConditionalExpression:function:${unitDigest}+46:x > 0->false`;

  const stateFile = join(repo.root, ".git/stryker-case.json");
  const counterFile = join(repo.root, ".git/stryker-counter.txt");
  writeFakePnpm(
    repo,
    `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, "utf8"));
if (args[1] === "vitest" && args.includes("--version")) { console.log("vitest/" + ${JSON.stringify(vitestVer)} + " darwin-arm64"); process.exit(0); }
if (args[1] === "tsc" && args.includes("--version")) { console.log("Version " + ${JSON.stringify(tsVer)}); process.exit(0); }
if (args[1] === "vitest") { process.exit(0); }
if (args[1] === "stryker" && args.includes("--version")) { console.log(${JSON.stringify(strykerVer)}); process.exit(0); }
if (args[1] === "stryker" && args.includes("--dryRunOnly")) {
  console.log("Instrumented 1 source file(s) with " + String(cfg.dryCount ?? 2) + " mutant(s)");
  process.exit(0);
}
if (args[1] === "stryker") {
  const count = fs.existsSync(${JSON.stringify(counterFile)}) ? Number(fs.readFileSync(${JSON.stringify(counterFile)}, "utf8")) : 0;
  fs.writeFileSync(${JSON.stringify(counterFile)}, String(count + 1));
  const mutateIdx = args.indexOf("--mutate");
  const mutateArg = mutateIdx >= 0 ? args[mutateIdx + 1].split(",") : ["src/a.ts"];
  const isReplay = args.includes("--concurrency") && args[args.indexOf("--concurrency") + 1] === "1";
  if (cfg.corruptSource) {
    fs.writeFileSync("src/a.ts", "corrupted\\n");
    process.exit(0);
  }
  if (isReplay && cfg.replayFailFirst && count === 1) {
    console.error("replay crashed");
    process.exit(1);
  }
  const rep = isReplay && cfg.replayReport ? structuredClone(cfg.replayReport) : cfg.report ? structuredClone(cfg.report) : undefined;
  if (rep) {
    if (rep.projectRoot === "$CWD") rep.projectRoot = fs.realpathSync(process.cwd());
    if (rep.config && rep.config.mutate === "$MUTATE") rep.config.mutate = mutateArg;
    fs.mkdirSync(".superman-ci", { recursive: true });
    fs.writeFileSync(".superman-ci/mutation.json", JSON.stringify(rep));
  }
  console.log(cfg.stdout ?? "Instrumented 1 source file(s) with " + String(cfg.instCount ?? 2) + " mutant(s)");
  process.exit(0);
}
process.exit(1);`,
  );

  const validReport = (mutants: Record<string, unknown>[], overrides: Record<string, unknown> = {}) => ({
    schemaVersion: "1.0",
    projectRoot: "$CWD",
    framework: { name: "StrykerJS", version: strykerVer, dependencies: { typescript: tsVer } },
    config: {
      inPlace: true,
      force: true,
      incremental: false,
      dryRunOnly: false,
      testRunner: "vitest",
      mutate: "$MUTATE",
      mutator: { excludedMutations },
    },
    thresholds: { high: 80, low: 60, break: null },
    testFiles: {
      "test/a.test.ts": {
        tests: [
          { id: "t1", name: "kills fault" },
          { id: "t2", name: "other test" },
        ],
      },
    },
    files: {
      "src/a.ts": {
        language: "typescript",
        source: srcText,
        mutants,
      },
    },
    ...overrides,
  });

  const mKilled1 = {
    id: "1",
    mutatorName: "ConditionalExpression",
    replacement: "true",
    status: "Killed",
    location: { start: { line: 1, column: 39 }, end: { line: 1, column: 44 } },
    killedBy: ["t1"],
    coveredBy: ["t1"],
    testsCompleted: 1,
    duration: 5,
  };
  const mKilled2 = {
    id: "2",
    mutatorName: "ConditionalExpression",
    replacement: "false",
    status: "Killed",
    location: { start: { line: 1, column: 47 }, end: { line: 1, column: 52 } },
    killedBy: ["t2"],
    coveredBy: ["t2"],
    testsCompleted: 1,
    duration: 5,
  };

  // Run schema/report error matrix on repo
  const reportCases: [string, Record<string, unknown>, RegExp][] = [
    ["corruptSource", { corruptSource: true }, /did not restore owned snapshot inputs/u],
    ["missingReport", { report: undefined }, /missing Stryker mutation report/u],
    ["badSchema", { report: { schemaVersion: "2.0" } }, /unknown Stryker schema/u],
    [
      "badExcluded",
      {
        report: validReport([mKilled1], {
          config: {
            inPlace: true,
            force: true,
            incremental: false,
            dryRunOnly: false,
            testRunner: "vitest",
            mutate: "$MUTATE",
            mutator: { excludedMutations: [] },
          },
        }),
      },
      /different excluded-mutator set/u,
    ],
    [
      "badThresholds",
      { report: validReport([mKilled1], { thresholds: { high: 80, low: 60, break: 50 } }) },
      /unknown Stryker threshold\/test schema/u,
    ],
    [
      "badTestFile",
      { report: validReport([mKilled1], { testFiles: { "test/a.test.ts": { tests: "nope" } } }) },
      /invalid Stryker test identities/u,
    ],
    [
      "emptyTests",
      { report: validReport([mKilled1], { testFiles: { "test/a.test.ts": { tests: [] } } }) },
      /missing Stryker test completion identities/u,
    ],
    [
      "badSource",
      {
        report: validReport([mKilled1], {
          files: { "src/a.ts": { language: "typescript", source: "other\n", mutants: [mKilled1] } },
        }),
      },
      /invalid Stryker file identity\/source/u,
    ],
    [
      "badStatus",
      { report: validReport([{ ...mKilled1, status: "Bogus" }]), instCount: 1 },
      /unknown or invalid Stryker mutant status/u,
    ],
    [
      "badLoc",
      {
        report: validReport([
          { ...mKilled1, location: { start: { line: 99, column: 1 }, end: { line: 99, column: 2 } } },
        ]),
        instCount: 1,
      },
      /invalid Stryker mutant location/u,
    ],
    [
      "badMeta",
      { report: validReport([{ ...mKilled1, testsCompleted: 999 }]), instCount: 1 },
      /invalid Stryker mutant completion metadata/u,
    ],
    [
      "badKilledBy",
      { report: validReport([{ ...mKilled1, killedBy: ["unknown-test"] }]), instCount: 1 },
      /inconsistent Stryker test identities/u,
    ],
    [
      "badStatusCombo",
      { report: validReport([{ ...mKilled1, status: "CompileError" }]), instCount: 1 },
      /inconsistent Stryker mutant status\/completion evidence/u,
    ],
    [
      "compileErr",
      {
        report: validReport([
          {
            id: "1",
            mutatorName: "ConditionalExpression",
            replacement: "true",
            status: "CompileError",
            location: { start: { line: 1, column: 39 }, end: { line: 1, column: 44 } },
          },
        ]),
        instCount: 1,
      },
      /incomplete or ambiguous mutation outcomes/u,
    ],
    [
      "unexcludedIgnored",
      {
        report: validReport([
          {
            id: "1",
            mutatorName: "ConditionalExpression",
            replacement: "true",
            status: "Ignored",
            statusReason: "manual",
            location: { start: { line: 1, column: 39 }, end: { line: 1, column: 44 } },
          },
        ]),
        instCount: 1,
      },
      /incomplete or ambiguous mutation outcomes/u,
    ],
    [
      "badCount",
      { report: validReport([mKilled1]), instCount: 5 },
      /zero mutants or inconsistent Stryker instrumented counters/u,
    ],
    [
      "unexplainedTimeout",
      {
        report: validReport([{ ...mKilled1, status: "Timeout", killedBy: undefined, statusReason: "timed out" }]),
        replayReport: validReport([
          { ...mKilled1, status: "Timeout", killedBy: undefined, statusReason: "still timed out" },
        ]),
        replayFailFirst: true,
        instCount: 1,
      },
      /unexplained mutant timeout/u,
    ],
  ];

  const r1 = runQualityDriver(
    t,
    repo.root,
    `import { rmSync, writeFileSync } from "node:fs";
const env = Deno.env.toObject();
const cases = ${JSON.stringify(reportCases.map(([name, cfg]) => [name, cfg]))};
for (const [name, cfg] of cases) {
  rmSync(${JSON.stringify(counterFile)}, { force: true });
  writeFileSync(${JSON.stringify(stateFile)}, JSON.stringify(cfg));
  out[name] = await run(() => qualityGate("G6", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSha)}, env));
}
`,
    { HEAD_REF: "ticket/demo-01" },
  );
  for (const [name, , expected] of reportCases) {
    const entry = r1[name] as { ok: boolean; error?: string };
    assert.equal(entry.ok, false, `${name} unexpectedly passed`);
    assert.match(entry.error ?? "", expected, name);
  }

  // Now test critical campaign (missing/ambiguous/occurrence+named faults), valid+reopened dispositions, confirmed Timeout + temporal disposition, and spec proposed first-baseline + assertInstrumentedCount!
  const makeCampaignRepo = (
    campaignObj: unknown,
    dispositionsObj: unknown,
    extra: { branch?: string; mutationPolicy?: Record<string, unknown> } = {},
  ) => {
    const r = qualityFixture(
      t,
      { "src/a.ts": srcText, "test/a.test.ts": "export {};\n" },
      {
        ...extra,
        extraPolicies: {
          ...(campaignObj ? { ".superman/ci/critical-campaign.json": JSON.stringify(campaignObj) } : {}),
          ...(dispositionsObj ? { ".superman/ci/mutation-dispositions.json": JSON.stringify(dispositionsObj) } : {}),
        },
      },
    );
    writeFakePnpm(
      r,
      `const cfg = JSON.parse(fs.readFileSync(${JSON.stringify(join(r.root, ".git/stryker-case.json"))}, "utf8"));
if (args[1] === "vitest" && args.includes("--version")) { console.log("vitest/" + ${JSON.stringify(vitestVer)} + " darwin-arm64"); process.exit(0); }
if (args[1] === "tsc" && args.includes("--version")) { console.log("Version " + ${JSON.stringify(tsVer)}); process.exit(0); }
if (args[1] === "vitest") { process.exit(0); }
if (args[1] === "stryker" && args.includes("--version")) { console.log(${JSON.stringify(strykerVer)}); process.exit(0); }
if (args[1] === "stryker" && args.includes("--dryRunOnly")) {
  console.log("Instrumented 1 source file(s) with " + String(cfg.dryCount ?? 2) + " mutant(s)");
  process.exit(0);
}
if (args[1] === "stryker") {
  const mutateIdx = args.indexOf("--mutate");
  const mutateArg = mutateIdx >= 0 ? args[mutateIdx + 1].split(",") : ["src/a.ts"];
  const isReplay = args.includes("--concurrency") && args[args.indexOf("--concurrency") + 1] === "1";
  const rep = structuredClone(isReplay && cfg.replayReport ? cfg.replayReport : cfg.report);
  if (rep.projectRoot === "$CWD") rep.projectRoot = fs.realpathSync(process.cwd());
  if (rep.config && rep.config.mutate === "$MUTATE") rep.config.mutate = mutateArg;
  fs.mkdirSync(".superman-ci", { recursive: true });
  fs.writeFileSync(".superman-ci/mutation.json", JSON.stringify(rep));
  const countOut = isReplay ? (cfg.replayInstCount ?? 1) : (cfg.instCount ?? 2);
  console.log("Instrumented 1 source file(s) with " + String(countOut) + " mutant(s)");
  process.exit(0);
}
process.exit(1);`,
    );
    return r;
  };

  // A: missing & ambiguous anchor
  const rMissingAnchor = makeCampaignRepo(
    {
      version: 1,
      root: "src",
      groups: [
        {
          id: "g1",
          case: "test/a.test.ts",
          name: "n",
          platform: "all",
          spans: [{ module: "a.ts", anchor: "NO_SUCH" }],
        },
      ],
    },
    undefined,
  );
  writeFileSync(
    join(rMissingAnchor.root, ".git/stryker-case.json"),
    JSON.stringify({ report: validReport([mKilled1, mKilled2]), instCount: 2 }),
  );

  const rAmbigAnchor = makeCampaignRepo(
    {
      version: 1,
      root: "src",
      groups: [
        { id: "g1", case: "test/a.test.ts", name: "n", platform: "all", spans: [{ module: "a.ts", anchor: "x > 0" }] },
      ],
    },
    undefined,
  );
  writeFileSync(
    join(rAmbigAnchor.root, ".git/stryker-case.json"),
    JSON.stringify({ report: validReport([mKilled1, mKilled2]), instCount: 2 }),
  );

  // B: occurrence + named fault (intended kill pass, wrong-test fail, unmatched fault fail) + equivalent/temporal/reopened dispositions
  const campValid = {
    version: 1,
    root: "src",
    groups: [
      {
        id: "g1",
        case: "test/a.test.ts",
        name: "n",
        platform: "all",
        spans: [
          {
            module: "a.ts",
            anchor: "x > 0",
            occurrence: 0,
            faults: [
              { replaced: "x > 0", mutatorName: "ConditionalExpression", replacement: "true", case: "kills fault" },
            ],
          },
          { module: "a.ts", anchor: "x > 0", occurrence: 1 },
        ],
      },
    ],
  };
  const dispEquiv = {
    version: 1,
    dispositions: [
      {
        identity: mutantId2,
        file: "src/a.ts",
        kind: "equivalent",
        status: "Survived",
        behaviour: "b",
        domain: "d",
        argument: "a",
        evidence: "e",
        approved: "2026-12-06",
        assumptions: [{ path: "src/a.ts", sha256: srcHash }],
      },
    ],
  };
  const dispTemp = {
    version: 1,
    dispositions: [
      {
        identity: mutantId2,
        file: "src/a.ts",
        kind: "temporal",
        status: "Timeout",
        behaviour: "b",
        domain: "d",
        argument: "a",
        evidence: "e",
        approved: "2026-12-06",
        assumptions: [{ path: "src/a.ts", sha256: srcHash }],
      },
    ],
  };
  const dispMoved = {
    version: 1,
    dispositions: [
      {
        identity: mutantId2,
        file: "src/a.ts",
        kind: "equivalent",
        status: "Survived",
        behaviour: "b",
        domain: "d",
        argument: "a",
        evidence: "e",
        approved: "2026-12-06",
        assumptions: [{ path: "src/a.ts", sha256: "0".repeat(64) }],
      },
    ],
  };

  const rEquiv = makeCampaignRepo(campValid, dispEquiv);
  const rTemp = makeCampaignRepo(campValid, dispTemp);
  const rMoved = makeCampaignRepo(campValid, dispMoved);

  // C: spec-kind first-baseline initialization with changed-hunks + forged score + assertInstrumentedCount mismatch + tightening failure
  const rSpec = makeCampaignRepo(undefined, undefined, {
    branch: "spec/init-first",
    mutationPolicy: { pullRequestSelection: "changed-hunks", budget: 10 },
  });
  // Probe exact qualityInputsHash via dummy ratchet
  rSpec.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: "0".repeat(64) }),
  );
  const badHashHead = rSpec.commit();
  writeFileSync(
    join(rSpec.root, ".git/stryker-case.json"),
    JSON.stringify({ report: validReport([mKilled1, mKilled2]), instCount: 2, dryCount: 2 }),
  );

  const r2 = runQualityDriver(
    t,
    rEquiv.root,
    `import { writeFileSync } from "node:fs";
const env = Deno.env.toObject();
const runOne = (root: string, base: string, head: string, branch = "ticket/demo-01", scope?: Record<string, unknown>) => {
  Deno.env.set("HEAD_REF", branch);
  return run(() =>
    qualityGate(
      "G6",
      root,
      base,
      head,
      { ...env, PATH: root + "/.tools" + ${JSON.stringify(delimiter)} + ${JSON.stringify(isolated.PATH)}, HEAD_REF: branch },
      scope as never,
    ),
  );
};
out.missingAnchor = await runOne(${JSON.stringify(rMissingAnchor.root)}, ${JSON.stringify(rMissingAnchor.git("rev-parse", "origin/main").trim())}, ${JSON.stringify(rMissingAnchor.git("rev-parse", "HEAD").trim())});
out.ambigAnchor = await runOne(${JSON.stringify(rAmbigAnchor.root)}, ${JSON.stringify(rAmbigAnchor.git("rev-parse", "origin/main").trim())}, ${JSON.stringify(rAmbigAnchor.git("rev-parse", "HEAD").trim())});

const eqBase = ${JSON.stringify(rEquiv.git("rev-parse", "origin/main").trim())};
const eqHead = ${JSON.stringify(rEquiv.git("rev-parse", "HEAD").trim())};
// Equiv disposition resolves Survived critical mutant + named fault killed by intended test -> PASS
writeFileSync(${JSON.stringify(join(rEquiv.root, ".git/stryker-case.json"))}, JSON.stringify({ report: ${JSON.stringify(validReport([mKilled1, { ...mKilled2, status: "Survived", killedBy: undefined }]))}, instCount: 2 }));
out.equivPass = await runOne(${JSON.stringify(rEquiv.root)}, eqBase, eqHead);
// Previously disposed mutant now Killed + named fault Killed -> PASS, both retained in evidence.mutants (disposition + namedFault)
writeFileSync(${JSON.stringify(join(rEquiv.root, ".git/stryker-case.json"))}, JSON.stringify({ report: ${JSON.stringify(validReport([mKilled1, mKilled2]))}, instCount: 2 }));
out.equivKilledDisposed = await runOne(${JSON.stringify(rEquiv.root)}, eqBase, eqHead);
// Raw outcome differs from reviewed (NoCoverage vs Survived) -> reopened -> FAIL
writeFileSync(${JSON.stringify(join(rEquiv.root, ".git/stryker-case.json"))}, JSON.stringify({ report: ${JSON.stringify(validReport([mKilled1, { ...mKilled2, status: "NoCoverage", killedBy: undefined, coveredBy: [] }]))}, instCount: 2 }));
out.equivStatusDiff = await runOne(${JSON.stringify(rEquiv.root)}, eqBase, eqHead);
// Named fault killed by wrong test -> FAIL
writeFileSync(${JSON.stringify(join(rEquiv.root, ".git/stryker-case.json"))}, JSON.stringify({ report: ${JSON.stringify(validReport([{ ...mKilled1, killedBy: ["t2"] }, mKilled2]))}, instCount: 2 }));
out.wrongFaultKiller = await runOne(${JSON.stringify(rEquiv.root)}, eqBase, eqHead);
// Named fault matches 0 mutants -> FAIL
writeFileSync(${JSON.stringify(join(rEquiv.root, ".git/stryker-case.json"))}, JSON.stringify({ report: ${JSON.stringify(validReport([mKilled2]))}, instCount: 1 }));
out.faultZeroMatch = await runOne(${JSON.stringify(rEquiv.root)}, eqBase, eqHead);

// Temporal disposition + confirmed Hit-limit Timeout isolated replay -> PASS
const tmBase = ${JSON.stringify(rTemp.git("rev-parse", "origin/main").trim())};
const tmHead = ${JSON.stringify(rTemp.git("rev-parse", "HEAD").trim())};
writeFileSync(${JSON.stringify(join(rTemp.root, ".git/stryker-case.json"))}, JSON.stringify({
  report: ${JSON.stringify(validReport([mKilled1, { ...mKilled2, status: "Timeout", statusReason: "Hit limit reached (500/500)", killedBy: undefined }]))},
  replayReport: ${JSON.stringify(validReport([{ ...mKilled2, status: "Timeout", statusReason: "Hit limit reached (500/500)", killedBy: undefined }]))},
  instCount: 2,
}));
out.tempPass = await runOne(${JSON.stringify(rTemp.root)}, tmBase, tmHead);

// Moved assumption -> reopened -> FAIL
const mvBase = ${JSON.stringify(rMoved.git("rev-parse", "origin/main").trim())};
const mvHead = ${JSON.stringify(rMoved.git("rev-parse", "HEAD").trim())};
writeFileSync(${JSON.stringify(join(rMoved.root, ".git/stryker-case.json"))}, JSON.stringify({ report: ${JSON.stringify(validReport([mKilled1, { ...mKilled2, status: "Survived", killedBy: undefined }]))}, instCount: 2 }));
out.movedReopened = await runOne(${JSON.stringify(rMoved.root)}, mvBase, mvHead);

// Spec first-baseline hash probe
const spBase = ${JSON.stringify(rSpec.git("rev-parse", "origin/main").trim())};
out.forgedHash = await runOne(${JSON.stringify(rSpec.root)}, spBase, ${JSON.stringify(badHashHead)}, "spec/init-first", { scope: "full", changedFiles: [], mutation: "pull-request" });
`,
    { HEAD_REF: "ticket/demo-01" },
  );

  assert.match(String((r2.missingAnchor as { error?: string }).error), /anchor is missing/u);
  assert.match(String((r2.ambigAnchor as { error?: string }).error), /anchor is ambiguous/u);
  assert.equal(
    (r2.equivPass as { ok: boolean; value?: { status?: string } }).value?.status,
    "pass",
    JSON.stringify(r2.equivPass),
  );
  const equivKilledValue = (
    r2.equivKilledDisposed as {
      ok: boolean;
      value?: { status?: string; evidence?: { mutants?: Record<string, unknown>[] } };
    }
  ).value;
  assert.equal(equivKilledValue?.status, "pass", JSON.stringify(r2.equivKilledDisposed));
  assert.equal(
    equivKilledValue?.evidence?.mutants?.length,
    2,
    "Killed mutants carrying namedFault or disposition must be retained in evidence.mutants",
  );
  assert.match(String((r2.equivStatusDiff as { error?: string }).error), /unresolved mandatory critical outcome/u);
  assert.match(String((r2.wrongFaultKiller as { error?: string }).error), /unresolved mandatory critical outcome/u);
  assert.match(String((r2.faultZeroMatch as { error?: string }).error), /matches 0 mutants/u);
  assert.equal(
    (r2.tempPass as { ok: boolean; value?: { status?: string } }).value?.status,
    "pass",
    JSON.stringify(r2.tempPass),
  );
  assert.match(String((r2.movedReopened as { error?: string }).error), /unresolved mandatory critical outcome/u);

  // Extract real hash for rSpec and verify: first-baseline init pass, slow-lane n/a, assertInstrumentedCount mismatch, forged proposed.mutationScore, and failed tightening
  const realHash = /actual ([a-f0-9]{64})/u.exec(String((r2.forgedHash as { error?: string }).error))?.[1];
  assert.ok(realHash, String((r2.forgedHash as { error?: string }).error));
  rSpec.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: realHash }),
  );
  const goodInitHead = rSpec.commit();
  rSpec.write("superman.ratchet.json", JSON.stringify({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: realHash }));
  const forgedScoreHead = rSpec.commit();

  // Also test failed tightening on a ticket branch where base has score 50 and candidate claims 100 while actual is 50
  const rTight = makeCampaignRepo(undefined, undefined, { branch: "spec/tight" });
  rTight.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: "0".repeat(64) }),
  );
  const tProbeHead = rTight.commit();

  const r3 = runQualityDriver(
    t,
    rSpec.root,
    `import { writeFileSync } from "node:fs";
const env = Deno.env.toObject();
const spRoot = ${JSON.stringify(rSpec.root)};
const spBase = ${JSON.stringify(rSpec.git("rev-parse", "origin/main").trim())};
const runSpec = (head: string, scope: Record<string, unknown>) => {
  Deno.env.set("HEAD_REF", "spec/init-first");
  return run(() =>
    qualityGate(
      "G6",
      spRoot,
      spBase,
      head,
      { ...env, PATH: spRoot + "/.tools" + ${JSON.stringify(delimiter)} + ${JSON.stringify(isolated.PATH)}, HEAD_REF: "spec/init-first" },
      scope as never,
    ),
  );
};
// First-baseline init pass (changed-hunks fast lane within budget)
writeFileSync(${JSON.stringify(join(rSpec.root, ".git/stryker-case.json"))}, JSON.stringify({ report: ${JSON.stringify(validReport([mKilled1, mKilled2]))}, instCount: 2, dryCount: 2 }));
out.firstInitPass = await runSpec(${JSON.stringify(goodInitHead)}, { scope: "full", changedFiles: [], mutation: "pull-request" });
// Slow lane within budget -> n/a
out.firstInitSlowNa = await runSpec(${JSON.stringify(goodInitHead)}, { scope: "full", changedFiles: [], mutation: "pull-request", slowLane: true });
// Instrumented count mismatch (dryCount=3 vs instCount=2)
writeFileSync(${JSON.stringify(join(rSpec.root, ".git/stryker-case.json"))}, JSON.stringify({ report: ${JSON.stringify(validReport([mKilled1, mKilled2]))}, instCount: 2, dryCount: 3 }));
out.countMismatch = await runSpec(${JSON.stringify(goodInitHead)}, { scope: "full", changedFiles: [], mutation: "pull-request" });
// Forged proposed.mutationScore
writeFileSync(${JSON.stringify(join(rSpec.root, ".git/stryker-case.json"))}, JSON.stringify({ report: ${JSON.stringify(validReport([mKilled1, mKilled2]))}, instCount: 2, dryCount: 2 }));
out.forgedScore = await runSpec(${JSON.stringify(forgedScoreHead)}, { scope: "full", changedFiles: [], mutation: "pull-request" });
// Probe hash for rTight
Deno.env.set("HEAD_REF", "spec/tight");
out.tProbe = await run(() => qualityGate("G6", ${JSON.stringify(rTight.root)}, ${JSON.stringify(rTight.git("rev-parse", "origin/main").trim())}, ${JSON.stringify(tProbeHead)}, { ...env, HEAD_REF: "spec/tight" }));
`,
    { HEAD_REF: "spec/init-first" },
  );

  const firstInitVal = (
    r3.firstInitPass as {
      value?: {
        status?: string;
        metrics?: { counts?: Record<string, number> };
        evidence?: { mutants?: Record<string, unknown>[] };
      };
    }
  ).value;
  assert.equal(firstInitVal?.status, "pass");
  assert.equal(firstInitVal?.metrics?.counts?.Killed, 2);
  assert.deepEqual(
    firstInitVal?.evidence?.mutants,
    [],
    "ordinary Killed mutants must be omitted from proposed baseline refresh evidence.mutants",
  );
  assert.equal((r3.firstInitSlowNa as { value?: { status?: string } }).value?.status, "n/a");
  assert.match(String((r3.countMismatch as { error?: string }).error), /not the 3 the routing counted/u);
  assert.match(
    String((r3.forgedScore as { error?: string }).error),
    /forged baseline metric; recorded mutationScore 50/u,
  );

  const tightHash = /actual ([a-f0-9]{64})/u.exec(String((r3.tProbe as { error?: string }).error))?.[1];
  assert.ok(tightHash);
  rTight.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: tightHash }),
  );
  rTight.commit();
  rTight.git("update-ref", "refs/remotes/origin/main", "HEAD");
  rTight.git("switch", "--quiet", "-c", "ticket/demo-01");
  rTight.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: tightHash }),
  );
  const tightFailHead = rTight.commit();
  writeFileSync(
    join(rTight.root, ".git/stryker-case.json"),
    JSON.stringify({
      report: validReport([mKilled1, { ...mKilled2, status: "Survived", killedBy: undefined }]),
      instCount: 2,
    }),
  );
  const r4 = runQualityDriver(
    t,
    rTight.root,
    `const env = Deno.env.toObject();
Deno.env.set("HEAD_REF", "ticket/demo-01");
out.tightFail = await run(() => qualityGate("G6", ${JSON.stringify(rTight.root)}, ${JSON.stringify(rTight.git("rev-parse", "origin/main").trim())}, ${JSON.stringify(tightFailHead)}, { ...env, HEAD_REF: "ticket/demo-01" }));
`,
    { HEAD_REF: "ticket/demo-01" },
  );
  assert.match(
    String((r4.tightFail as { error?: string }).error),
    /whole-repo mutation ratchet 50 is below proposed 100/u,
  );
});

test("Deno qualityGate exercises scanner syntax edge cases, staged G5 guards, jscpd ignore comments, critical survivor comparison, and baseline states", (t) => {
  const boot = JSON.parse(readFileSync(join(repository, ".superman/ci/bootstrap.json"), "utf8"));
  const strykerVer = boot.tools.stryker;
  const tsVer = boot.tools.typescript;
  const vitestVer = boot.tools.vitest;
  const excludedMutations =
    JSON.parse(readFileSync(join(repository, "stryker.config.json"), "utf8")).mutator?.excludedMutations ?? [];

  // 1. Rich syntax file exercising scanTokens/sourceUnits edge cases (strings with escapes, nested templates, regex char class & division, generator, interface method, single-arg async arrow, ASI block, trailing comment)
  const richSrc = [
    "/* block comment */",
    "const s1 = \"a\\\"b\"; const s2 = 'c\\'d';",
    ["const t1 = `pre\\`$", "{1 + (2 > 0 ? `in\\$", "{3}` : '')}post`;"].join(""),
    "export async function* gen(x: number): AsyncGenerator<number> {",
    "  const r = /[a/b\\/]\\/c/gu;",
    "  const d = (x + 1) / 2;",
    "  if (r.test('a')) yield d;",
    "}",
    "interface Shape { run(a: number): void; }",
    "export const arr = async x => { return x; };",
    "export const bare = x => { return x + 1; };",
    "function call() { return 1; }",
    "call()",
    "{ const standalone = 2; }",
    "// eof comment without newline",
  ].join("\n");

  const rSyn = qualityFixture(t, { "src/rich.ts": richSrc, "test/rich.test.ts": "export {};\n" });
  writeFakePnpm(
    rSyn,
    `if (args[1] === "vitest" && args.includes("--version")) { console.log("vitest/" + ${JSON.stringify(vitestVer)} + " darwin-arm64"); process.exit(0); }
if (args[1] === "tsc" && args.includes("--version")) { console.log("Version " + ${JSON.stringify(tsVer)}); process.exit(0); }
if (args[1] === "stryker" && args.includes("--version")) { console.log(${JSON.stringify(strykerVer)}); process.exit(0); }
if (args[1] === "stryker") {
  const mutateIdx = args.indexOf("--mutate");
  const mutateArg = mutateIdx >= 0 ? args[mutateIdx + 1].split(",") : ["src/rich.ts"];
  const rep = {
    schemaVersion: "1.0",
    projectRoot: fs.realpathSync(process.cwd()),
    framework: { name: "StrykerJS", version: ${JSON.stringify(strykerVer)}, dependencies: { typescript: ${JSON.stringify(tsVer)} } },
    config: { inPlace: true, force: true, incremental: false, dryRunOnly: false, testRunner: "vitest", mutate: mutateArg, mutator: { excludedMutations: ${JSON.stringify(excludedMutations)} } },
    thresholds: { high: 80, low: 60, break: null },
    testFiles: { "test/rich.test.ts": { tests: [{ id: "t1", name: "rich" }] } },
    files: {
      "src/rich.ts": {
        language: "typescript",
        source: ${JSON.stringify(richSrc)},
        mutants: [
          { id: "m1", mutatorName: "ArithmeticOperator", replacement: "-", status: "Killed", location: { start: { line: 6, column: 15 }, end: { line: 6, column: 20 } }, killedBy: ["t1"], coveredBy: ["t1"], testsCompleted: 1, duration: 2 },
          { id: "m2", mutatorName: "ArithmeticOperator", replacement: "-", status: "Killed", location: { start: { line: 11, column: 35 }, end: { line: 11, column: 40 } }, killedBy: ["t1"], coveredBy: ["t1"], testsCompleted: 1, duration: 2 },
          { id: "m3", mutatorName: "ArithmeticOperator", replacement: "-", status: "Killed", location: { start: { line: 14, column: 3 }, end: { line: 14, column: 24 } }, killedBy: ["t1"], coveredBy: ["t1"], testsCompleted: 1, duration: 2 },
        ],
      },
    },
  };
  fs.mkdirSync(".superman-ci", { recursive: true });
  fs.writeFileSync(".superman-ci/mutation.json", JSON.stringify(rep));
  console.log("Instrumented 1 source file(s) with 3 mutant(s)");
  process.exit(0);
}
process.exit(1);`,
  );

  // 2. jscpd:ignore-start comment refusal + staged G5 profile/index/version refusals
  const rJscpd = qualityFixture(t, {
    "src/ign.ts": "// jscpd:ignore-start\nexport const x = 1;\n// jscpd:ignore-end\n",
  });
  const rStaged = qualityFixture(t, {});
  const sBase = rStaged.git("rev-parse", "origin/main").trim();
  rStaged.write("src/s.ts", "export const s = 1;\n");
  const sHead = rStaged.commit();
  const stagedProfiles: Record<string, string> = {};
  for (const [key, content] of [
    ["badFloors", JSON.stringify({ minTokens: 10, minLines: 5 })],
    ["hasThreshold", JSON.stringify({ minTokens: 50, minLines: 5, threshold: 5 })],
    ["hasIgnore", JSON.stringify({ minTokens: 50, minLines: 5, ignore: ["src/**"] })],
  ]) {
    const r = qualityFixture(t, {});
    r.write(".jscpd.json", content);
    r.write("src/s.ts", "export const s = 1;\n");
    r.commit();
    stagedProfiles[key] = r.root;
  }

  // 3. Critical module comparison introducing a new survivor (without critical-campaign blocking first), plus delegated/failing critical cases, plus G5 first-baseline pass & proposed-equals-base hash error
  const critSrc = "export function c(x: number) { return x > 0 ? 1 : 0; }\n";
  const rCrit = qualityFixture(
    t,
    { "src/crit.ts": critSrc, "test/crit.test.ts": "export {};\n" },
    {
      branch: "spec/crit-init",
      mutationPolicy: {
        pullRequestSelection: "changed-hunks",
        budget: 20,
        critical: [{ id: "crit-1", module: "src/crit.ts", case: "test/crit.test.ts", runner: "vitest" }],
      },
    },
  );
  const critState = join(rCrit.root, ".git/crit-case.json");
  writeFakePnpm(
    rCrit,
    `const cfg = fs.existsSync(${JSON.stringify(critState)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(critState)}, "utf8")) : {};
if (args[1] === "vitest" && args.includes("--version")) { console.log("vitest/" + ${JSON.stringify(vitestVer)} + " darwin-arm64"); process.exit(0); }
if (args[1] === "vitest") { process.exit(cfg.vitestFail ? 1 : 0); }
if (args[1] === "tsc" && args.includes("--version")) { console.log("Version " + ${JSON.stringify(tsVer)}); process.exit(0); }
if (args[1] === "jscpd" && args.includes("--version")) { console.log("jscpd 5.4.2"); process.exit(0); }
if (args[1] === "jscpd") {
  const outIdx = args.indexOf("--output");
  const outDir = outIdx >= 0 ? args[outIdx + 1] : ".superman-ci/duplication";
  fs.mkdirSync(outDir, { recursive: true });
  const tot = { clones: 0, duplicatedLines: 0, duplicatedTokens: 0, lines: 1, newClones: 0, newDuplicatedLines: 0, sources: 1, tokens: 20, percentage: 0, percentageTokens: 0 };
  fs.writeFileSync(path.join(outDir, "jscpd-report.json"), JSON.stringify({ duplicates: [], statistics: { detectionDate: new Date().toISOString(), formats: { typescript: tot }, total: tot } }));
  process.exit(0);
}
if (args[1] === "stryker" && args.includes("--version")) { console.log(${JSON.stringify(strykerVer)}); process.exit(0); }
if (args[1] === "stryker" && args.includes("--dryRunOnly")) {
  console.log("Instrumented 1 source file(s) with 1 mutant(s)");
  process.exit(0);
}
if (args[1] === "stryker") {
  const mutateIdx = args.indexOf("--mutate");
  const mutateArg = mutateIdx >= 0 ? args[mutateIdx + 1].split(",") : ["src/crit.ts"];
  const isBase = path.basename(process.cwd()) === "base";
  const status = !isBase && cfg.candSurvive ? "Survived" : "Killed";
  const rep = {
    schemaVersion: "1.0",
    projectRoot: fs.realpathSync(process.cwd()),
    framework: { name: "StrykerJS", version: ${JSON.stringify(strykerVer)}, dependencies: { typescript: ${JSON.stringify(tsVer)} } },
    config: { inPlace: true, force: true, incremental: false, dryRunOnly: false, testRunner: "vitest", mutate: mutateArg, mutator: { excludedMutations: ${JSON.stringify(excludedMutations)} } },
    thresholds: { high: 80, low: 60, break: null },
    testFiles: { "test/crit.test.ts": { tests: [{ id: "t1", name: "crit" }] } },
    files: {
      "src/crit.ts": {
        language: "typescript",
        source: ${JSON.stringify(critSrc)},
        mutants: [{
          id: "c1",
          mutatorName: "ConditionalExpression",
          replacement: "true",
          status,
          location: { start: { line: 1, column: 39 }, end: { line: 1, column: 44 } },
          ...(status === "Killed" ? { killedBy: ["t1"] } : {}),
          coveredBy: ["t1"],
          testsCompleted: 1,
          duration: 2,
        }],
      },
    },
  };
  fs.mkdirSync(".superman-ci", { recursive: true });
  fs.writeFileSync(".superman-ci/mutation.json", JSON.stringify(rep));
  console.log("Instrumented 1 source file(s) with 1 mutant(s)");
  process.exit(0);
}
process.exit(1);`,
  );

  // Probe exact hash for rCrit
  rCrit.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: "0".repeat(64) }),
  );
  const critProbeHead = rCrit.commit();

  const out1 = runQualityDriver(
    t,
    rSyn.root,
    `import { writeFileSync } from "node:fs";
const env = Deno.env.toObject();
const withTools = (root: string, extra: Record<string, string> = {}) => ({
  ...env,
  PATH: root + "/.tools" + ${JSON.stringify(delimiter)} + ${JSON.stringify(isolated.PATH)},
  ...extra,
});
out.rich = await run(() => qualityGate("G6", ${JSON.stringify(rSyn.root)}, ${JSON.stringify(rSyn.git("rev-parse", "origin/main").trim())}, ${JSON.stringify(rSyn.git("rev-parse", "HEAD").trim())}, withTools(${JSON.stringify(rSyn.root)}, { HEAD_REF: "ticket/demo-01" })));
out.jscpdIgnore = await run(() => qualityGate("G5", ${JSON.stringify(rJscpd.root)}, ${JSON.stringify(rJscpd.git("rev-parse", "origin/main").trim())}, ${JSON.stringify(rJscpd.git("rev-parse", "HEAD").trim())}, withTools(${JSON.stringify(rJscpd.root)}, { HEAD_REF: "ticket/demo-01" })));
out.stagedMissingIdx = await run(() => qualityGate("G5", ${JSON.stringify(rStaged.root)}, ${JSON.stringify(sBase)}, ${JSON.stringify(sHead)}, withTools(${JSON.stringify(rStaged.root)}), { scope: "staged", changedFiles: ["src/not-in-index.ts"] }));
out.stagedBadList = await run(() => qualityGate("G5", ${JSON.stringify(rStaged.root)}, ${JSON.stringify(sBase)}, ${JSON.stringify(sHead)}, withTools(${JSON.stringify(rStaged.root)}), { scope: "staged", changedFiles: [""] }));
for (const [k, dir] of Object.entries(${JSON.stringify(stagedProfiles)})) {
  out["staged_" + k] = await run(() => qualityGate("G5", dir, "HEAD", "HEAD", withTools(dir), { scope: "staged", changedFiles: ["src/s.ts"] }));
}
// Critical case delegated via SUPERMAN_CRITICAL_CASE_CHILD=1 & failing critical case
Deno.env.set("HEAD_REF", "spec/crit-init");
out.critProbe = await run(() => qualityGate("G6", ${JSON.stringify(rCrit.root)}, ${JSON.stringify(rCrit.git("rev-parse", "origin/main").trim())}, ${JSON.stringify(critProbeHead)}, withTools(${JSON.stringify(rCrit.root)}, { HEAD_REF: "spec/crit-init", SUPERMAN_CRITICAL_CASE_CHILD: "1" })));
writeFileSync(${JSON.stringify(critState)}, JSON.stringify({ vitestFail: true }));
out.critCaseFail = await run(() => qualityGate("G6", ${JSON.stringify(rCrit.root)}, ${JSON.stringify(rCrit.git("rev-parse", "origin/main").trim())}, ${JSON.stringify(critProbeHead)}, withTools(${JSON.stringify(rCrit.root)}, { HEAD_REF: "spec/crit-init" })));
writeFileSync(${JSON.stringify(critState)}, JSON.stringify({}));
`,
    { HEAD_REF: "ticket/demo-01" },
  );

  assert.equal((out1.rich as { value?: { status?: string } }).value?.status, "pass", JSON.stringify(out1.rich));
  assert.match(String((out1.jscpdIgnore as { error?: string }).error), /source-level jscpd ignore range is forbidden/u);
  assert.equal((out1.stagedMissingIdx as { value?: { status?: string } }).value?.status, "n/a");
  assert.match(String((out1.stagedBadList as { error?: string }).error), /list it was given is invalid/u);
  assert.match(
    String((out1.staged_badFloors as { error?: string }).error),
    /does not declare the reviewed clone floors/u,
  );
  assert.match(String((out1.staged_hasThreshold as { error?: string }).error), /must not own a duplication threshold/u);
  assert.match(String((out1.staged_hasIgnore as { error?: string }).error), /must not ignore sources/u);
  assert.match(String((out1.critCaseFail as { error?: string }).error), /declared critical case crit-1 failed/u);

  const critHash = /actual ([a-f0-9]{64})/u.exec(String((out1.critProbe as { error?: string }).error))?.[1];
  assert.ok(critHash, String((out1.critProbe as { error?: string }).error));

  // Commit valid ratchet on spec/crit-init, run G5 first-baseline pass, then advance origin/main, then:
  // (a) ticket touching test/crit.test.ts with candSurvive=true -> hits changed-hunks critical routing + ownBase + introduced critical survivor!
  // (b) spec branch moving policy input while keeping old base hash -> hits "recorded qualityInputsHash is the approved base's"!
  // (c) ordinary branch proposing a baseline refresh -> hits "only a spec-kind PR can refresh a recorded baseline"!
  rCrit.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: critHash }),
  );
  const g5FirstHead = rCrit.commit();
  const g5FirstBase = rCrit.git("rev-parse", "origin/main").trim();

  // Promote to origin/main
  rCrit.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const promotedBase = rCrit.git("rev-parse", "HEAD").trim();

  rCrit.git("switch", "--quiet", "-c", "ticket/demo-01");
  rCrit.write("test/crit.test.ts", "// weakened\nexport {};\n");
  const critTouchHead = rCrit.commit();

  // Ordinary branch trying to refresh recorded baseline with changed decision
  rCrit.git("reset", "--hard", promotedBase);
  rCrit.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: "b".repeat(64), decision: "g#1" }),
  );
  const ordRefreshHead = rCrit.commit();

  // Spec branch changing stryker.config.json while recording old base hash in superman.ratchet.json
  rCrit.git("switch", "--quiet", "-c", "spec/stale-hash", promotedBase);
  const stryker = JSON.parse(readFileSync(join(rCrit.root, "stryker.config.json"), "utf8"));
  rCrit.write("stryker.config.json", JSON.stringify({ ...stryker, timeoutMS: stryker.timeoutMS + 7 }));
  rCrit.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: critHash, decision: "g#2" }),
  );
  const staleHashHead = rCrit.commit();

  const out2 = runQualityDriver(
    t,
    rCrit.root,
    `import { writeFileSync } from "node:fs";
const env = Deno.env.toObject();
const withBranch = (branch: string) => {
  Deno.env.set("HEAD_REF", branch);
  return { ...env, PATH: ${JSON.stringify(join(rCrit.root, ".tools"))} + ${JSON.stringify(delimiter)} + ${JSON.stringify(isolated.PATH)}, HEAD_REF: branch };
};
out.g5FirstPass = await run(() => qualityGate("G5", ${JSON.stringify(rCrit.root)}, ${JSON.stringify(g5FirstBase)}, ${JSON.stringify(g5FirstHead)}, withBranch("spec/crit-init")));
writeFileSync(${JSON.stringify(critState)}, JSON.stringify({ candSurvive: true }));
out.critIntroduced = await run(() => qualityGate("G6", ${JSON.stringify(rCrit.root)}, ${JSON.stringify(promotedBase)}, ${JSON.stringify(critTouchHead)}, withBranch("ticket/demo-01"), { scope: "full", changedFiles: [], mutation: "pull-request" }));
out.ordRefresh = await run(() => qualityGate("G6", ${JSON.stringify(rCrit.root)}, ${JSON.stringify(promotedBase)}, ${JSON.stringify(ordRefreshHead)}, withBranch("ticket/demo-01")));
out.staleBaseHash = await run(() => qualityGate("G6", ${JSON.stringify(rCrit.root)}, ${JSON.stringify(promotedBase)}, ${JSON.stringify(staleHashHead)}, withBranch("spec/stale-hash")));
`,
    { HEAD_REF: "spec/crit-init" },
  );

  assert.equal(
    (out2.g5FirstPass as { value?: { status?: string } }).value?.status,
    "pass",
    JSON.stringify(out2.g5FirstPass),
  );
  assert.match(
    String((out2.critIntroduced as { error?: string }).error),
    /introduced critical survivor in src\/crit\.ts/u,
  );
  assert.match(
    String((out2.ordRefresh as { error?: string }).error),
    /only a spec-kind PR can refresh a recorded baseline/u,
  );
  assert.match(
    String((out2.staleBaseHash as { error?: string }).error),
    /changed measurement inputs; qualityInputsHash/u,
  );
});

test("Deno qualityGate retains confirmed Timeout replays, dispositions, and namedFault proofs while omitting ordinary Killed mutants across non-refresh summaries", (t) => {
  const boot = JSON.parse(readFileSync(join(repository, ".superman/ci/bootstrap.json"), "utf8"));
  const strykerVer = boot.tools.stryker;
  const tsVer = boot.tools.typescript;
  const vitestVer = boot.tools.vitest;
  const excludedMutations =
    JSON.parse(readFileSync(join(repository, "stryker.config.json"), "utf8")).mutator?.excludedMutations ?? [];

  const srcText = [
    "export function f(x: number) {",
    "  const a = x > 0;",
    "  const b = x > 0;",
    "  const c = x > 0;",
    "  const d = x > 0;",
    "  return a && b && c && d;",
    "}",
    "",
  ].join("\n");
  const srcHash = createHash("sha256").update(srcText).digest("hex");
  const unitDigest = createHash("sha256").update(srcText.trimEnd()).digest("hex");
  const offsets = [...srcText.matchAll(/x > 0/gu)].map((match) => match.index);
  assert.equal(offsets.length, 4);
  const idDisposedKilled = `ConditionalExpression:function:${unitDigest}+${offsets[1]}:x > 0->false`;
  const idTimeout = `ConditionalExpression:function:${unitDigest}+${offsets[2]}:x > 0->false`;

  const campaign = {
    version: 1,
    root: "src",
    groups: [
      {
        id: "g1",
        case: "test/a.test.ts",
        name: "n",
        platform: "all",
        spans: ["a.ts", "new.ts"].map((module) => ({
          module,
          anchor: "x > 0",
          occurrence: 0,
          faults: [
            { replaced: "x > 0", mutatorName: "ConditionalExpression", replacement: "true", case: "kills fault" },
          ],
        })),
      },
    ],
  };
  const dispositions = {
    version: 1,
    dispositions: ["src/a.ts", "src/new.ts"].flatMap((file) => [
      {
        identity: idDisposedKilled,
        file,
        kind: "equivalent",
        status: "Survived",
        behaviour: "b",
        domain: "d",
        argument: "a",
        evidence: "e",
        approved: "2026-12-06",
        assumptions: [{ path: file, sha256: srcHash }],
      },
      {
        identity: idTimeout,
        file,
        kind: "temporal",
        status: "Timeout",
        behaviour: "b",
        domain: "d",
        argument: "a",
        evidence: "e",
        approved: "2026-12-06",
        assumptions: [{ path: file, sha256: srcHash }],
      },
    ]),
  };

  const repo = qualityFixture(
    t,
    { "src/a.ts": "export const placeholder = 0;\n", "test/a.test.ts": "export {};\n" },
    {
      branch: "spec/trim-setup",
      mutationPolicy: { pullRequestSelection: "changed-hunks", budget: 20 },
      extraPolicies: {
        ".superman/ci/critical-campaign.json": JSON.stringify(campaign),
        ".superman/ci/mutation-dispositions.json": JSON.stringify(dispositions),
      },
    },
  );

  const mNamedFault = {
    id: "1",
    mutatorName: "ConditionalExpression",
    replacement: "true",
    status: "Killed",
    location: { start: { line: 2, column: 13 }, end: { line: 2, column: 18 } },
    killedBy: ["t1"],
    coveredBy: ["t1"],
    testsCompleted: 1,
    duration: 5,
  };
  const mDisposedKilled = {
    id: "2",
    mutatorName: "ConditionalExpression",
    replacement: "false",
    status: "Killed",
    location: { start: { line: 3, column: 13 }, end: { line: 3, column: 18 } },
    killedBy: ["t2"],
    coveredBy: ["t2"],
    testsCompleted: 1,
    duration: 5,
  };
  const mTimeout = {
    id: "3",
    mutatorName: "ConditionalExpression",
    replacement: "false",
    status: "Timeout",
    statusReason: "Hit limit reached (500/500)",
    location: { start: { line: 4, column: 13 }, end: { line: 4, column: 18 } },
    coveredBy: ["t1"],
    testsCompleted: 1,
    duration: 5,
  };
  const mOrdinaryKilled = {
    id: "4",
    mutatorName: "ConditionalExpression",
    replacement: "true",
    status: "Killed",
    location: { start: { line: 5, column: 13 }, end: { line: 5, column: 18 } },
    killedBy: ["t2"],
    coveredBy: ["t2"],
    testsCompleted: 1,
    duration: 5,
  };
  const allMutants = [mNamedFault, mDisposedKilled, mTimeout, mOrdinaryKilled];

  writeFakePnpm(
    repo,
    `if (args[1] === "vitest" && args.includes("--version")) { console.log("vitest/" + ${JSON.stringify(vitestVer)} + " darwin-arm64"); process.exit(0); }
if (args[1] === "tsc" && args.includes("--version")) { console.log("Version " + ${JSON.stringify(tsVer)}); process.exit(0); }
if (args[1] === "vitest") { process.exit(0); }
if (args[1] === "stryker" && args.includes("--version")) { console.log(${JSON.stringify(strykerVer)}); process.exit(0); }
if (args[1] === "stryker" && args.includes("--dryRunOnly")) {
  const mutateIdx = args.indexOf("--mutate");
  const mutateArg = mutateIdx >= 0 ? args[mutateIdx + 1].split(",") : ["src/a.ts"];
  console.log("Instrumented " + String(mutateArg.length) + " source file(s) with " + String(mutateArg.length * 4) + " mutant(s)");
  process.exit(0);
}
if (args[1] === "stryker") {
  const mutateIdx = args.indexOf("--mutate");
  const mutateArg = mutateIdx >= 0 ? args[mutateIdx + 1].split(",") : ["src/a.ts"];
  const isReplay = args.includes("--concurrency") && args[args.indexOf("--concurrency") + 1] === "1";
  const files = {};
  for (const selector of mutateArg) {
    const file = selector.split(":")[0];
    files[file] = {
      language: "typescript",
      source: ${JSON.stringify(srcText)},
      mutants: isReplay ? [${JSON.stringify(mTimeout)}] : ${JSON.stringify(allMutants)},
    };
  }
  const rep = {
    schemaVersion: "1.0",
    projectRoot: fs.realpathSync(process.cwd()),
    framework: { name: "StrykerJS", version: ${JSON.stringify(strykerVer)}, dependencies: { typescript: ${JSON.stringify(tsVer)} } },
    config: { inPlace: true, force: true, incremental: false, dryRunOnly: false, testRunner: "vitest", mutate: mutateArg, mutator: { excludedMutations: ${JSON.stringify(excludedMutations)} } },
    thresholds: { high: 80, low: 60, break: null },
    testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "kills fault" }, { id: "t2", name: "other test" }] } },
    files,
  };
  fs.mkdirSync(".superman-ci", { recursive: true });
  fs.writeFileSync(".superman-ci/mutation.json", JSON.stringify(rep));
  const count = isReplay ? 1 : mutateArg.length * 4;
  console.log("Instrumented " + String(Object.keys(files).length) + " source file(s) with " + String(count) + " mutant(s)");
  process.exit(0);
}
process.exit(1);`,
  );

  // Probe exact qualityInputsHash on spec/trim-setup
  repo.write(
    "superman.ratchet.json",
    JSON.stringify({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: "0".repeat(64) }),
  );
  const probeHead = repo.commit();
  const probeOut = runQualityDriver(
    t,
    repo.root,
    `const env = Deno.env.toObject();
Deno.env.set("HEAD_REF", "spec/trim-setup");
out.probe = await run(() => qualityGate("G6", ${JSON.stringify(repo.root)}, ${JSON.stringify(repo.git("rev-parse", "origin/main").trim())}, ${JSON.stringify(probeHead)}, { ...env, HEAD_REF: "spec/trim-setup" }));
`,
    { HEAD_REF: "spec/trim-setup" },
  );
  const exactHash = /actual ([a-f0-9]{64})/u.exec(String((probeOut.probe as { error?: string }).error))?.[1];
  assert.ok(exactHash, String((probeOut.probe as { error?: string }).error));

  // Commit approved base with placeholder src/a.ts + baseline score 50
  repo.write("superman.ratchet.json", JSON.stringify({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: exactHash }));
  repo.commit();
  repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const placeholderBase = repo.git("rev-parse", "HEAD").trim();

  // Path 1: pull-request changed-hunks comparison.candidate modifying src/a.ts
  repo.git("switch", "--quiet", "-c", "ticket/demo-01");
  repo.write("src/a.ts", srcText);
  const prHead = repo.commit();

  // Promote src/a.ts = srcText to origin/main (still with baseline score 50)
  repo.git("update-ref", "refs/remotes/origin/main", prHead);
  const fullBase = prHead;

  // Path 2: ticket ratchetTightening (50 -> 75) on full lane
  repo.write("superman.ratchet.json", JSON.stringify({ jscpdPct: 0, mutationScore: 75, qualityInputsHash: exactHash }));
  const tightenHead = repo.commit();

  // Path 3: non-changed-hunks initialization adding src/new.ts
  repo.git("reset", "--hard", fullBase);
  repo.write("src/new.ts", srcText);
  const initNewHead = repo.commit();

  // Path 4: corpus (nightly) lane comparing base & candidate on main
  repo.git("switch", "--quiet", "-C", "main", fullBase);
  repo.write("README.md", "nightly\n");
  const corpusHead = repo.commit();
  const corpusEnv = forgeRunEnv(repo.root, "schedule", "main");

  const results = runQualityDriver(
    t,
    repo.root,
    `const env = Deno.env.toObject();
const runCase = (base: string, head: string, branch: string, scope: Record<string, unknown>, extra: Record<string, string> = {}) => {
  Deno.env.set("HEAD_REF", branch);
  return run(() => qualityGate("G6", ${JSON.stringify(repo.root)}, base, head, { ...env, HEAD_REF: branch, ...extra }, scope as never));
};
out.prChanged = await runCase(${JSON.stringify(placeholderBase)}, ${JSON.stringify(prHead)}, "ticket/demo-01", { scope: "full", changedFiles: [], mutation: "pull-request" });
out.tighten = await runCase(${JSON.stringify(fullBase)}, ${JSON.stringify(tightenHead)}, "ticket/demo-01", { scope: "full", changedFiles: [], mutation: "full" });
out.initNew = await runCase(${JSON.stringify(fullBase)}, ${JSON.stringify(initNewHead)}, "ticket/demo-01", { scope: "full", changedFiles: [], mutation: "full" });
out.corpus = await runCase(${JSON.stringify(fullBase)}, ${JSON.stringify(corpusHead)}, "main", { scope: "full", changedFiles: [], mutation: "corpus" }, ${JSON.stringify(corpusEnv)});
`,
    { HEAD_REF: "ticket/demo-01" },
  );

  type TrimmedSummary = {
    counts?: Record<string, number>;
    totalMutants?: number;
    survivors?: unknown[];
    mutants?: Record<string, unknown>[];
  };
  const assertPreservedEvidence = (summary: TrimmedSummary | undefined, label: string, judged = true) => {
    assert.ok(summary, `expected ${label} summary`);
    assert.equal(summary.counts?.Killed, 3, `${label} must keep raw Killed count (including ordinary Killed)`);
    assert.equal(summary.counts?.Timeout, 1, `${label} must keep raw Timeout count`);
    assert.equal(summary.totalMutants, 4, `${label} must keep raw totalMutants`);
    assert.deepEqual(
      summary.survivors,
      [],
      `${label} has no Survived/NoCoverage entries (Timeout is not in survivors)`,
    );
    assert.ok(Array.isArray(summary.mutants), `${label} must retain filtered mutants array`);
    assert.equal(
      summary.mutants.length,
      judged ? 3 : 1,
      judged
        ? `${label} must retain Timeout + namedFault + disposed-Killed and omit ordinary Killed`
        : `${label} (base) must retain confirmed Timeout and omit unjudged Killed mutants`,
    );
    assert.equal(
      summary.mutants.some((m) => m.id === "4"),
      false,
      `${label} must omit ordinary Killed mutant`,
    );
    const timeoutEntry = summary.mutants.find((m) => m.status === "Timeout") as
      | {
          nontermination?: string;
          replays?: Array<{ durationMs?: number; statusReason?: string }>;
          disposition?: { kind?: string };
        }
      | undefined;
    assert.ok(timeoutEntry, `${label} must retain confirmed Timeout mutant`);
    assert.equal(timeoutEntry.nontermination, "confirmed", `${label} Timeout must keep nontermination proof`);
    assert.ok(
      Array.isArray(timeoutEntry.replays) && timeoutEntry.replays.length === 1,
      `${label} Timeout must keep replays`,
    );
    assert.equal(timeoutEntry.replays[0]?.statusReason, "Hit limit reached (500/500)");
    assert.equal(typeof timeoutEntry.replays[0]?.durationMs, "number");
    if (judged) {
      assert.equal(timeoutEntry.disposition?.kind, "temporal", `${label} Timeout must keep temporal disposition`);

      const namedFaultEntry = summary.mutants.find((m) => m.namedFault !== undefined) as
        | { status?: string; namedFault?: { intendedKill?: boolean } }
        | undefined;
      assert.ok(namedFaultEntry, `${label} must retain Killed mutant carrying namedFault`);
      assert.equal(namedFaultEntry.status, "Killed");
      assert.equal(namedFaultEntry.namedFault?.intendedKill, true);

      const disposedKilledEntry = summary.mutants.find((m) => m.status === "Killed" && m.disposition !== undefined) as
        | { disposition?: { kind?: string } }
        | undefined;
      assert.ok(disposedKilledEntry, `${label} must retain Killed mutant carrying disposition`);
      assert.equal(disposedKilledEntry.disposition?.kind, "equivalent");
    }
  };

  const prVal = (
    results.prChanged as {
      ok: boolean;
      value?: { status?: string; metrics?: { comparison?: { candidate?: TrimmedSummary } } };
    }
  ).value;
  assert.equal(prVal?.status, "pass", JSON.stringify(results.prChanged));
  assertPreservedEvidence(prVal?.metrics?.comparison?.candidate, "comparison.candidate (changed-hunks)");

  const tightenVal = (
    results.tighten as { ok: boolean; value?: { status?: string; metrics?: { ratchetTightening?: TrimmedSummary } } }
  ).value;
  assert.equal(tightenVal?.status, "pass", JSON.stringify(results.tighten));
  assertPreservedEvidence(tightenVal?.metrics?.ratchetTightening, "metrics.ratchetTightening");

  const initNewVal = (
    results.initNew as { ok: boolean; value?: { status?: string; metrics?: { initialization?: TrimmedSummary } } }
  ).value;
  assert.equal(initNewVal?.status, "pass", JSON.stringify(results.initNew));
  assertPreservedEvidence(initNewVal?.metrics?.initialization, "metrics.initialization");

  const corpusVal = (
    results.corpus as {
      ok: boolean;
      value?: { status?: string; metrics?: { comparison?: { base?: TrimmedSummary; candidate?: TrimmedSummary } } };
    }
  ).value;
  assert.equal(corpusVal?.status, "pass", JSON.stringify(results.corpus));
  assertPreservedEvidence(corpusVal?.metrics?.comparison?.base, "corpus comparison.base", false);
  assertPreservedEvidence(corpusVal?.metrics?.comparison?.candidate, "corpus comparison.candidate", true);
});

test("Deno qualityGate routes changed-hunks ratchetTightening through pre-count slow-lane routing and records dryRunMs timing", (t) => {
  const boot = JSON.parse(readFileSync(join(repository, ".superman/ci/bootstrap.json"), "utf8"));
  const strykerVer = boot.tools.stryker;
  const tsVer = boot.tools.typescript;
  const vitestVer = boot.tools.vitest;
  const excludedMutations =
    JSON.parse(readFileSync(join(repository, "stryker.config.json"), "utf8")).mutator?.excludedMutations ?? [];

  const srcText = "export function calc(x: number) { return x > 0 ? x + 1 : x - 1; }\n";
  const m1 = {
    id: "1",
    mutatorName: "ConditionalExpression",
    replacement: "true",
    status: "Killed",
    location: { start: { line: 1, column: 42 }, end: { line: 1, column: 47 } },
    killedBy: ["t1"],
    coveredBy: ["t1"],
    testsCompleted: 1,
    duration: 2,
  };
  const m2 = {
    id: "2",
    mutatorName: "ArithmeticOperator",
    replacement: "-",
    status: "Killed",
    location: { start: { line: 1, column: 50 }, end: { line: 1, column: 55 } },
    killedBy: ["t1"],
    coveredBy: ["t1"],
    testsCompleted: 1,
    duration: 2,
  };
  const m3 = {
    id: "3",
    mutatorName: "ArithmeticOperator",
    replacement: "+",
    status: "Killed",
    location: { start: { line: 1, column: 58 }, end: { line: 1, column: 63 } },
    killedBy: ["t1"],
    coveredBy: ["t1"],
    testsCompleted: 1,
    duration: 2,
  };
  const mutants = [m1, m2, m3];

  const makeTighteningRepo = (budget: number) => {
    const repo = qualityFixture(
      t,
      { "src/a.ts": srcText, "test/a.test.ts": "export {};\n" },
      {
        branch: "spec/tighten-setup",
        mutationPolicy: { pullRequestSelection: "changed-hunks", budget },
      },
    );
    const logFile = join(repo.root, ".git/stryker-calls.json");
    const cfgFile = join(repo.root, ".git/stryker-cfg.json");
    writeFakePnpm(
      repo,
      `const cfg = fs.existsSync(${JSON.stringify(cfgFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(cfgFile)}, "utf8")) : {};
const log = fs.existsSync(${JSON.stringify(logFile)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(logFile)}, "utf8")) : [];
if (args[1] === "vitest" && args.includes("--version")) { console.log("vitest/" + ${JSON.stringify(vitestVer)} + " darwin-arm64"); process.exit(0); }
if (args[1] === "tsc" && args.includes("--version")) { console.log("Version " + ${JSON.stringify(tsVer)}); process.exit(0); }
if (args[1] === "stryker" && args.includes("--version")) { console.log(${JSON.stringify(strykerVer)}); process.exit(0); }
if (args[1] === "stryker" && args.includes("--dryRunOnly")) {
  log.push({ kind: "dryRun", args });
  fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(log));
  console.log("Instrumented 1 source file(s) with " + String(cfg.dryCount ?? 3) + " mutant(s)");
  process.exit(0);
}
if (args[1] === "stryker") {
  log.push({ kind: "measure", args });
  fs.writeFileSync(${JSON.stringify(logFile)}, JSON.stringify(log));
  const mutateIdx = args.indexOf("--mutate");
  const mutateArg = mutateIdx >= 0 ? args[mutateIdx + 1].split(",") : ["src/a.ts"];
  const runMutants = cfg.surviveFirst
    ? [{ ...${JSON.stringify(mutants)}[0], status: "Survived", killedBy: undefined }, ...${JSON.stringify(mutants)}.slice(1)]
    : ${JSON.stringify(mutants)};
  const rep = {
    schemaVersion: "1.0",
    projectRoot: fs.realpathSync(process.cwd()),
    framework: { name: "StrykerJS", version: ${JSON.stringify(strykerVer)}, dependencies: { typescript: ${JSON.stringify(tsVer)} } },
    config: { inPlace: true, force: true, incremental: false, dryRunOnly: false, testRunner: "vitest", mutate: mutateArg, mutator: { excludedMutations: ${JSON.stringify(excludedMutations)} } },
    thresholds: { high: 80, low: 60, break: null },
    testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "calc" }] } },
    files: { "src/a.ts": { language: "typescript", source: fs.readFileSync("src/a.ts", "utf8"), mutants: runMutants } },
  };
  fs.mkdirSync(".superman-ci", { recursive: true });
  fs.writeFileSync(".superman-ci/mutation.json", JSON.stringify(rep));
  console.log("Instrumented 1 source file(s) with " + String(cfg.instCount ?? 3) + " mutant(s)");
  process.exit(0);
}
process.exit(1);`,
    );
    repo.write(
      "superman.ratchet.json",
      JSON.stringify({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: "0".repeat(64) }),
    );
    const probeHead = repo.commit();
    const probeOut = runQualityDriver(
      t,
      repo.root,
      `const env = Deno.env.toObject();
Deno.env.set("HEAD_REF", "spec/tighten-setup");
out.probe = await run(() => qualityGate("G6", ${JSON.stringify(repo.root)}, ${JSON.stringify(repo.git("rev-parse", "origin/main").trim())}, ${JSON.stringify(probeHead)}, { ...env, HEAD_REF: "spec/tighten-setup" }));
`,
      { HEAD_REF: "spec/tighten-setup" },
    );
    const hash = /actual ([a-f0-9]{64})/u.exec(String((probeOut.probe as { error?: string }).error))?.[1];
    assert.ok(hash, String((probeOut.probe as { error?: string }).error));
    repo.write("superman.ratchet.json", JSON.stringify({ jscpdPct: 0, mutationScore: 50, qualityInputsHash: hash }));
    const baseSha = repo.commit();
    repo.git("update-ref", "refs/remotes/origin/main", baseSha);
    repo.git("switch", "--quiet", "-c", "ticket/demo-01");
    repo.write("superman.ratchet.json", JSON.stringify({ jscpdPct: 0, mutationScore: 100, qualityInputsHash: hash }));
    const pureTightenHead = repo.commit();
    repo.write("src/a.ts", "export function calc(x: number) { return x > 0 ? x + 2 : x - 1; }\n");
    const mixedTightenHead = repo.commit();
    return { repo, baseSha, pureTightenHead, mixedTightenHead, logFile, cfgFile };
  };

  // Over-budget tightening (budget=2, whole scope=3 mutants)
  const over = makeTighteningRepo(2);
  // In-budget tightening (budget=10, whole scope=3 mutants)
  const within = makeTighteningRepo(10);

  const out = runQualityDriver(
    t,
    over.repo.root,
    `import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const env = Deno.env.toObject();
const readLog = (logFile: string) => (existsSync(logFile) ? JSON.parse(readFileSync(logFile, "utf8")) : []);
const call = async (root: string, base: string, head: string, slowLane: boolean, logFile: string) => {
  rmSync(logFile, { force: true });
  Deno.env.set("HEAD_REF", "ticket/demo-01");
  try {
    const value = await qualityGate(
      "G6",
      root,
      base,
      head,
      { ...env, PATH: root + "/.tools" + ${JSON.stringify(delimiter)} + ${JSON.stringify(isolated.PATH)}, HEAD_REF: "ticket/demo-01" },
      { scope: "full", changedFiles: [], mutation: "pull-request", ...(slowLane ? { slowLane: true } : {}) },
    );
    return { ok: true, value, calls: readLog(logFile) };
  } catch (e) {
    const err = e as { message?: string; kind?: string; evidence?: Record<string, unknown> };
    return {
      ok: false,
      error: err.message ?? String(e),
      kind: err.kind,
      evidence: err.evidence,
      calls: readLog(logFile),
    };
  }
};
out.overPureFast = await call(${JSON.stringify(over.repo.root)}, ${JSON.stringify(over.baseSha)}, ${JSON.stringify(over.pureTightenHead)}, false, ${JSON.stringify(over.logFile)});
out.overPureSlow = await call(${JSON.stringify(over.repo.root)}, ${JSON.stringify(over.baseSha)}, ${JSON.stringify(over.pureTightenHead)}, true, ${JSON.stringify(over.logFile)});
out.overMixedFast = await call(${JSON.stringify(over.repo.root)}, ${JSON.stringify(over.baseSha)}, ${JSON.stringify(over.mixedTightenHead)}, false, ${JSON.stringify(over.logFile)});
out.overMixedSlow = await call(${JSON.stringify(over.repo.root)}, ${JSON.stringify(over.baseSha)}, ${JSON.stringify(over.mixedTightenHead)}, true, ${JSON.stringify(over.logFile)});
writeFileSync(${JSON.stringify(over.cfgFile)}, JSON.stringify({ dryCount: 4, instCount: 3 }));
out.overCountMismatch = await call(${JSON.stringify(over.repo.root)}, ${JSON.stringify(over.baseSha)}, ${JSON.stringify(over.pureTightenHead)}, true, ${JSON.stringify(over.logFile)});
writeFileSync(${JSON.stringify(over.cfgFile)}, JSON.stringify({ surviveFirst: true }));
out.overScoreBelowProposed = await call(${JSON.stringify(over.repo.root)}, ${JSON.stringify(over.baseSha)}, ${JSON.stringify(over.pureTightenHead)}, true, ${JSON.stringify(over.logFile)});
rmSync(${JSON.stringify(over.cfgFile)}, { force: true });
out.withinPureFast = await call(${JSON.stringify(within.repo.root)}, ${JSON.stringify(within.baseSha)}, ${JSON.stringify(within.pureTightenHead)}, false, ${JSON.stringify(within.logFile)});
out.withinPureSlow = await call(${JSON.stringify(within.repo.root)}, ${JSON.stringify(within.baseSha)}, ${JSON.stringify(within.pureTightenHead)}, true, ${JSON.stringify(within.logFile)});
`,
    { HEAD_REF: "ticket/demo-01" },
  );

  type CallOutcome = {
    ok: boolean;
    error?: string;
    kind?: string;
    evidence?: { slowLane?: { required?: boolean; mutants?: number; budget?: number; dryRunMs?: number } };
    value?: {
      status?: string;
      reason?: string;
      metrics?: {
        comparison?: { files?: string[]; blocking?: number; candidate?: { mutationScore?: number } };
        ratchetTightening?: { mutationScore?: number };
      };
      evidence?: { slowLane?: { required?: boolean; mutants?: number; budget?: number; dryRunMs?: number } };
    };
    calls: Array<{ kind: string; args: string[] }>;
  };

  // 1. Over-budget pure tightening: fast lane fails slow-lane-required without calling mutate()!
  const overPureFast = out.overPureFast as CallOutcome;
  assert.equal(overPureFast.ok, false, JSON.stringify(overPureFast));
  assert.equal(overPureFast.kind, "slow-lane-required");
  assert.match(
    overPureFast.error ?? "",
    /the ratchet tightening instruments 3 mutant\(s\), over the declared fast-lane budget of 2/u,
  );
  assert.equal(overPureFast.evidence?.slowLane?.required, true);
  assert.equal(overPureFast.evidence?.slowLane?.mutants, 3);
  assert.equal(overPureFast.evidence?.slowLane?.budget, 2);
  assert.ok(
    Number.isSafeInteger(overPureFast.evidence?.slowLane?.dryRunMs) &&
      (overPureFast.evidence?.slowLane?.dryRunMs ?? -1) >= 0,
    `expected nonnegative integer dryRunMs, got ${JSON.stringify(overPureFast.evidence?.slowLane)}`,
  );
  assert.deepEqual(
    overPureFast.calls.map((c) => c.kind),
    ["dryRun"],
    "fast lane must never burn measurement time before routing over-budget ratchetTightening to g6-slow",
  );

  // 2. Over-budget pure tightening: g6-slow measures it and passes with accurate reason & dryRunMs
  const overPureSlow = out.overPureSlow as CallOutcome;
  assert.equal(overPureSlow.ok, true, JSON.stringify(overPureSlow));
  assert.equal(overPureSlow.value?.status, "pass");
  assert.equal(overPureSlow.value?.reason, "whole-repo mutation ratchet tightening measured");
  assert.equal(overPureSlow.value?.metrics?.ratchetTightening?.mutationScore, 100);
  assert.equal(overPureSlow.value?.evidence?.slowLane?.required, true);
  assert.equal(overPureSlow.value?.evidence?.slowLane?.mutants, 3);
  assert.ok(Number.isSafeInteger(overPureSlow.value?.evidence?.slowLane?.dryRunMs));
  assert.deepEqual(
    overPureSlow.calls.map((c) => c.kind),
    ["dryRun", "measure"],
  );

  // 3. Over-budget mixed (changed file + tightening): fast lane sums both dry runs (3+3=6) and routes to g6-slow without measuring
  const overMixedFast = out.overMixedFast as CallOutcome;
  assert.equal(overMixedFast.ok, false, JSON.stringify(overMixedFast));
  assert.equal(overMixedFast.kind, "slow-lane-required");
  assert.match(
    overMixedFast.error ?? "",
    /the lane instruments 6 mutant\(s\), over the declared fast-lane budget of 2/u,
  );
  assert.equal(overMixedFast.evidence?.slowLane?.mutants, 6);
  assert.ok(Number.isSafeInteger(overMixedFast.evidence?.slowLane?.dryRunMs));
  assert.deepEqual(
    overMixedFast.calls.map((c) => c.kind),
    ["dryRun", "dryRun"],
  );

  // 4. Over-budget mixed: g6-slow measures selection + whole-scope tightening in order and records comparison
  const overMixedSlow = out.overMixedSlow as CallOutcome;
  assert.equal(overMixedSlow.ok, true, JSON.stringify(overMixedSlow));
  assert.equal(overMixedSlow.value?.status, "pass");
  assert.equal(overMixedSlow.value?.metrics?.ratchetTightening?.mutationScore, 100);
  assert.deepEqual(overMixedSlow.value?.metrics?.comparison?.files, ["src/a.ts"]);
  assert.ok((overMixedSlow.value?.metrics?.comparison?.blocking ?? 0) >= 1);
  assert.equal(overMixedSlow.value?.metrics?.comparison?.candidate?.mutationScore, 100);
  assert.equal(overMixedSlow.value?.evidence?.slowLane?.mutants, 6);
  assert.deepEqual(
    overMixedSlow.calls.map((c) => c.kind),
    ["dryRun", "dryRun", "measure", "measure"],
  );

  // 5. Slow-lane tightening fails closed if instrumented count drifts from dry-run count
  const overCountMismatch = out.overCountMismatch as CallOutcome;
  assert.equal(overCountMismatch.ok, false, JSON.stringify(overCountMismatch));
  assert.equal(overCountMismatch.kind, "incomplete-report");
  assert.match(overCountMismatch.error ?? "", /not the 4 the routing counted/u);

  // 5b. Slow-lane tightening fails closed with policy-refusal when measured whole-repo score is below candidateBaseline.mutationScore
  const overScoreBelowProposed = out.overScoreBelowProposed as CallOutcome;
  assert.equal(overScoreBelowProposed.ok, false, JSON.stringify(overScoreBelowProposed));
  assert.equal(overScoreBelowProposed.kind, "policy-refusal");
  assert.match(overScoreBelowProposed.error ?? "", /whole-repo mutation ratchet .* is below proposed 100/u);

  // 6. In-budget tightening: fast lane passes; slow lane returns n/a with recorded routing + dryRunMs
  const withinPureFast = out.withinPureFast as CallOutcome;
  assert.equal(withinPureFast.ok, true, JSON.stringify(withinPureFast));
  assert.equal(withinPureFast.value?.status, "pass");
  assert.equal(withinPureFast.value?.reason, "whole-repo mutation ratchet tightening measured");
  assert.equal(withinPureFast.value?.evidence?.slowLane?.required, false);
  assert.equal(withinPureFast.value?.evidence?.slowLane?.mutants, 3);
  assert.ok(Number.isSafeInteger(withinPureFast.value?.evidence?.slowLane?.dryRunMs));

  const withinPureSlow = out.withinPureSlow as CallOutcome;
  assert.equal(withinPureSlow.ok, true, JSON.stringify(withinPureSlow));
  assert.equal(withinPureSlow.value?.status, "n/a");
  assert.equal(withinPureSlow.value?.evidence?.slowLane?.required, false);
  assert.equal(withinPureSlow.value?.evidence?.slowLane?.mutants, 3);
  assert.ok(Number.isSafeInteger(withinPureSlow.value?.evidence?.slowLane?.dryRunMs));
});

function qualityToolVersions() {
  const boot = JSON.parse(readFileSync(join(repository, ".superman/ci/bootstrap.json"), "utf8"));
  const excludedMutations =
    JSON.parse(readFileSync(join(repository, "stryker.config.json"), "utf8")).mutator?.excludedMutations ?? [];
  return {
    strykerVer: boot.tools.stryker as string,
    tsVer: boot.tools.typescript as string,
    vitestVer: boot.tools.vitest as string,
    excludedMutations,
  };
}

test("Deno qualityGate hermeticEnvironment forwards trimmed ARCHGATE_BIN and SUPERMAN_DENO_BIN while omitting blank/whitespace values and stripping unrelated host env", (t) => {
  const { strykerVer, tsVer, vitestVer, excludedMutations } = qualityToolVersions();

  const srcText = "export function ok(x: number) { return x > 0; }\n";
  const repo = qualityFixture(t, { "src/a.ts": srcText, "test/a.test.ts": "export {};\n" });
  const baseSha = repo.git("rev-parse", "origin/main").trim();
  const headSha = repo.git("rev-parse", "HEAD").trim();
  const envLog = join(repo.root, ".git/hermetic-env.json");

  writeFakePnpm(
    repo,
    `const recordEnv = (tool) => {
  const existing = fs.existsSync(${JSON.stringify(envLog)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(envLog)}, "utf8")) : {};
  existing[tool] = {
    hasArchgate: Object.hasOwn(process.env, "ARCHGATE_BIN"),
    archgateBin: process.env.ARCHGATE_BIN ?? null,
    hasDeno: Object.hasOwn(process.env, "SUPERMAN_DENO_BIN"),
    denoBin: process.env.SUPERMAN_DENO_BIN ?? null,
    hasSecret: Object.hasOwn(process.env, "SUPERMAN_TEST_HOST_SECRET"),
    home: process.env.HOME ?? null,
  };
  fs.writeFileSync(${JSON.stringify(envLog)}, JSON.stringify(existing));
};
if (args[1] === "jscpd" && args.includes("--version")) { console.log("jscpd 5.4.2"); process.exit(0); }
if (args[1] === "jscpd") {
  recordEnv("jscpd");
  const outIdx = args.indexOf("--output");
  const outDir = outIdx >= 0 ? args[outIdx + 1] : ".superman-ci/duplication";
  fs.mkdirSync(outDir, { recursive: true });
  const tot = { clones: 0, duplicatedLines: 0, duplicatedTokens: 0, lines: 1, newClones: 0, newDuplicatedLines: 0, sources: 1, tokens: 12, percentage: 0, percentageTokens: 0 };
  fs.writeFileSync(path.join(outDir, "jscpd-report.json"), JSON.stringify({ duplicates: [], statistics: { detectionDate: new Date().toISOString(), formats: { typescript: tot }, total: tot } }));
  process.exit(0);
}
if (args[1] === "vitest" && args.includes("--version")) { console.log("vitest/" + ${JSON.stringify(vitestVer)} + " darwin-arm64"); process.exit(0); }
if (args[1] === "tsc" && args.includes("--version")) { console.log("Version " + ${JSON.stringify(tsVer)}); process.exit(0); }
if (args[1] === "stryker" && args.includes("--version")) { console.log(${JSON.stringify(strykerVer)}); process.exit(0); }
if (args[1] === "stryker") {
  recordEnv("stryker");
  const mutateIdx = args.indexOf("--mutate");
  const mutateArg = mutateIdx >= 0 ? args[mutateIdx + 1].split(",") : ["src/a.ts"];
  const rep = {
    schemaVersion: "1.0",
    projectRoot: fs.realpathSync(process.cwd()),
    framework: { name: "StrykerJS", version: ${JSON.stringify(strykerVer)}, dependencies: { typescript: ${JSON.stringify(tsVer)} } },
    config: { inPlace: true, force: true, incremental: false, dryRunOnly: false, testRunner: "vitest", mutate: mutateArg, mutator: { excludedMutations: ${JSON.stringify(excludedMutations)} } },
    thresholds: { high: 80, low: 60, break: null },
    testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "ok" }] } },
    files: {
      "src/a.ts": {
        language: "typescript",
        source: ${JSON.stringify(srcText)},
        mutants: [{ id: "1", mutatorName: "ConditionalExpression", replacement: "true", status: "Killed", location: { start: { line: 1, column: 40 }, end: { line: 1, column: 45 } }, killedBy: ["t1"], coveredBy: ["t1"], testsCompleted: 1, duration: 2 }],
      },
    },
  };
  fs.mkdirSync(".superman-ci", { recursive: true });
  fs.writeFileSync(".superman-ci/mutation.json", JSON.stringify(rep));
  console.log("Instrumented 1 source file(s) with 1 mutant(s)");
  process.exit(0);
}
process.exit(1);`,
  );

  const hostHome = "/caller/home/must-not-leak";
  const out = runQualityDriver(
    t,
    repo.root,
    `import { readFileSync, rmSync } from "node:fs";
const baseEnv = {
  ...Deno.env.toObject(),
  HOME: ${JSON.stringify(hostHome)},
  SUPERMAN_TEST_HOST_SECRET: "secret-value",
  HEAD_REF: "ticket/demo-01",
};
const runCase = async (archgate: string | undefined, denoBin: string | undefined) => {
  rmSync(${JSON.stringify(envLog)}, { force: true });
  const env = { ...baseEnv };
  if (archgate === undefined) delete env.ARCHGATE_BIN;
  else env.ARCHGATE_BIN = archgate;
  if (denoBin === undefined) delete env.SUPERMAN_DENO_BIN;
  else env.SUPERMAN_DENO_BIN = denoBin;
  const g5 = await qualityGate("G5", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSha)}, env);
  const g6 = await qualityGate("G6", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSha)}, env);
  return { g5: g5.status, g6: g6.status, recorded: JSON.parse(readFileSync(${JSON.stringify(envLog)}, "utf8")) };
};
out.withTrimmedBins = await runCase("  /pinned/tools/archgate  ", "\\t/pinned/tools/deno\\n");
out.withoutBins = await runCase(undefined, undefined);
out.emptyBins = await runCase("", "");
out.whitespaceBins = await runCase("   \\t  ", " \\n ");
`,
    { HEAD_REF: "ticket/demo-01" },
  );

  type EnvSnapshot = {
    hasArchgate: boolean;
    archgateBin: string | null;
    hasDeno: boolean;
    denoBin: string | null;
    hasSecret: boolean;
    home: string | null;
  };
  type EnvCase = { g5: string; g6: string; recorded: { jscpd: EnvSnapshot; stryker: EnvSnapshot } };

  const withBins = out.withTrimmedBins as EnvCase;
  assert.equal(withBins.g5, "pass");
  assert.equal(withBins.g6, "pass");
  for (const tool of ["jscpd", "stryker"] as const) {
    assert.equal(withBins.recorded[tool].hasArchgate, true, `${tool} must receive ARCHGATE_BIN when set`);
    assert.equal(withBins.recorded[tool].archgateBin, "/pinned/tools/archgate");
    assert.equal(withBins.recorded[tool].hasDeno, true, `${tool} must receive SUPERMAN_DENO_BIN when set`);
    assert.equal(withBins.recorded[tool].denoBin, "/pinned/tools/deno");
    assert.equal(withBins.recorded[tool].hasSecret, false, `${tool} must not inherit unrelated host env`);
    assert.notEqual(withBins.recorded[tool].home, hostHome, `${tool} must use isolated scratch HOME`);
  }

  for (const key of ["withoutBins", "emptyBins", "whitespaceBins"] as const) {
    const row = out[key] as EnvCase;
    assert.equal(row.g5, "pass");
    assert.equal(row.g6, "pass");
    for (const tool of ["jscpd", "stryker"] as const) {
      assert.equal(row.recorded[tool].hasArchgate, false, `${key} ${tool} must omit blank/unset ARCHGATE_BIN`);
      assert.equal(row.recorded[tool].hasDeno, false, `${key} ${tool} must omit blank/unset SUPERMAN_DENO_BIN`);
      assert.equal(row.recorded[tool].hasSecret, false);
    }
  }
});

test("Deno qualityGate isolates TMPDIR per Stryker worker via preload without leaking to version probes, jscpd, or child overrides", (t) => {
  const { strykerVer, tsVer, vitestVer, excludedMutations } = qualityToolVersions();

  const srcText = "export function ok(x: number) { return x > 0; }\n";
  const repo = qualityFixture(t, { "src/a.ts": srcText, "test/a.test.ts": "export {};\n" });
  const baseSha = repo.git("rev-parse", "origin/main").trim();
  const headSha = repo.git("rev-parse", "HEAD").trim();
  const probeLog = join(repo.root, ".git/worker-tmp-probe.json");
  const capturedPreload = join(repo.root, ".git/captured-stryker-worker-tmp.mjs");

  writeFakePnpm(
    repo,
    `const url = await import("node:url");
const record = (key, value) => {
  const existing = fs.existsSync(${JSON.stringify(probeLog)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(probeLog)}, "utf8")) : {};
  existing[key] = value;
  fs.writeFileSync(${JSON.stringify(probeLog)}, JSON.stringify(existing));
};
if (args[1] === "jscpd" && args.includes("--version")) { console.log("jscpd 5.4.2"); process.exit(0); }
if (args[1] === "jscpd") {
  record("jscpd", { hasNodeOptions: Object.hasOwn(process.env, "NODE_OPTIONS"), hasRoot: Object.hasOwn(process.env, "SUPERMAN_STRYKER_WORKER_TMP_ROOT") });
  const outIdx = args.indexOf("--output");
  const outDir = outIdx >= 0 ? args[outIdx + 1] : ".superman-ci/duplication";
  fs.mkdirSync(outDir, { recursive: true });
  const tot = { clones: 0, duplicatedLines: 0, duplicatedTokens: 0, lines: 1, newClones: 0, newDuplicatedLines: 0, sources: 1, tokens: 12, percentage: 0, percentageTokens: 0 };
  fs.writeFileSync(path.join(outDir, "jscpd-report.json"), JSON.stringify({ duplicates: [], statistics: { detectionDate: new Date().toISOString(), formats: { typescript: tot }, total: tot } }));
  process.exit(0);
}
if (args[1] === "vitest" && args.includes("--version")) { console.log("vitest/" + ${JSON.stringify(vitestVer)} + " darwin-arm64"); process.exit(0); }
if (args[1] === "tsc" && args.includes("--version")) { console.log("Version " + ${JSON.stringify(tsVer)}); process.exit(0); }
if (args[1] === "stryker" && args.includes("--version")) {
  record("strykerVersion", { hasNodeOptions: Object.hasOwn(process.env, "NODE_OPTIONS"), hasRoot: Object.hasOwn(process.env, "SUPERMAN_STRYKER_WORKER_TMP_ROOT") });
  console.log(${JSON.stringify(strykerVer)});
  process.exit(0);
}
if (args[1] === "stryker") {
  const nodeOptions = process.env.NODE_OPTIONS ?? null;
  const workerRoot = process.env.SUPERMAN_STRYKER_WORKER_TMP_ROOT ?? null;
  const preloadPath = nodeOptions?.startsWith("--import=file://") ? url.fileURLToPath(nodeOptions.slice("--import=".length)) : null;
  if (preloadPath && fs.existsSync(preloadPath)) {
    fs.copyFileSync(preloadPath, ${JSON.stringify(capturedPreload)});
  }
  record("strykerRun", {
    parentTmpdir: process.env.TMPDIR ?? null,
    nodeOptions,
    workerRoot,
    workerRootExists: Boolean(workerRoot && fs.existsSync(workerRoot)),
    preloadExists: Boolean(preloadPath && fs.existsSync(preloadPath)),
  });
  const mutateIdx = args.indexOf("--mutate");
  const mutateArg = mutateIdx >= 0 ? args[mutateIdx + 1].split(",") : ["src/a.ts"];
  const rep = {
    schemaVersion: "1.0",
    projectRoot: fs.realpathSync(process.cwd()),
    framework: { name: "StrykerJS", version: ${JSON.stringify(strykerVer)}, dependencies: { typescript: ${JSON.stringify(tsVer)} } },
    config: { inPlace: true, force: true, incremental: false, dryRunOnly: false, testRunner: "vitest", mutate: mutateArg, mutator: { excludedMutations: ${JSON.stringify(excludedMutations)} } },
    thresholds: { high: 80, low: 60, break: null },
    testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "ok" }] } },
    files: {
      "src/a.ts": {
        language: "typescript",
        source: ${JSON.stringify(srcText)},
        mutants: [{ id: "1", mutatorName: "ConditionalExpression", replacement: "true", status: "Killed", location: { start: { line: 1, column: 40 }, end: { line: 1, column: 45 } }, killedBy: ["t1"], coveredBy: ["t1"], testsCompleted: 1, duration: 2 }],
      },
    },
  };
  fs.mkdirSync(".superman-ci", { recursive: true });
  fs.writeFileSync(".superman-ci/mutation.json", JSON.stringify(rep));
  console.log("Instrumented 1 source file(s) with 1 mutant(s)");
  process.exit(0);
}
process.exit(1);`,
  );

  const out = runQualityDriver(
    t,
    repo.root,
    `import { readFileSync } from "node:fs";
const env = { ...Deno.env.toObject(), NODE_OPTIONS: "--max-old-space-size=999", HEAD_REF: "ticket/demo-01" };
const g5 = await qualityGate("G5", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSha)}, env);
const g6 = await qualityGate("G6", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSha)}, env);
out.g5 = g5.status;
out.g6 = g6.status;
out.probe = JSON.parse(readFileSync(${JSON.stringify(probeLog)}, "utf8"));
`,
    { HEAD_REF: "ticket/demo-01" },
  );

  assert.equal(out.g5, "pass");
  assert.equal(out.g6, "pass");
  const probe = out.probe as {
    jscpd: { hasNodeOptions: boolean; hasRoot: boolean };
    strykerVersion: { hasNodeOptions: boolean; hasRoot: boolean };
    strykerRun: {
      parentTmpdir: string;
      nodeOptions: string | null;
      workerRoot: string | null;
      workerRootExists: boolean;
      preloadExists: boolean;
    };
  };
  assert.equal(probe.jscpd.hasNodeOptions, false, "jscpd must not receive Stryker preload or host NODE_OPTIONS");
  assert.equal(probe.jscpd.hasRoot, false);
  assert.equal(probe.strykerVersion.hasNodeOptions, false, "stryker --version must not receive Stryker preload");
  assert.equal(probe.strykerVersion.hasRoot, false);
  assert.match(probe.strykerRun.nodeOptions ?? "", /^--import=file:\/\/\/.*stryker-worker-tmp\.mjs$/u);
  assert.ok(probe.strykerRun.workerRoot, "stryker run must receive SUPERMAN_STRYKER_WORKER_TMP_ROOT");
  assert.equal(probe.strykerRun.workerRootExists, true);
  assert.equal(probe.strykerRun.preloadExists, true);
  assert.equal(existsSync(probe.strykerRun.workerRoot), false, "temporary worker root must be cleaned up after G6");

  // Exercise the exact preload script generated by quality.ts through Node's NODE_OPTIONS seam.
  const workerRoot = mkdtempSync(join(tmpdir(), "superman-worker-probe-"));
  const parentTmp = mkdtempSync(join(tmpdir(), "superman-parent-tmp-"));
  t.after(() => {
    rmSync(workerRoot, { recursive: true, force: true });
    rmSync(parentTmp, { recursive: true, force: true });
  });
  const preloadOption = `--import=${pathToFileURL(capturedPreload).href}`;
  const probeWorker = (extraEnv: Record<string, string | undefined>) => {
    const res = runOwned(
      process.execPath,
      [
        "-e",
        [
          'const fs = require("node:fs");',
          'const os = require("node:os");',
          "console.log(JSON.stringify({ tmpdir: os.tmpdir(), envTmpdir: process.env.TMPDIR, envTemp: process.env.TEMP, envTmp: process.env.TMP, isolated: process.env.SUPERMAN_STRYKER_WORKER_ISOLATED ?? null, exists: fs.existsSync(os.tmpdir()) }));",
        ].join(" "),
      ],
      {
        encoding: "utf8",
        timeout: 30_000,
        env: {
          PATH: isolated.PATH,
          TMPDIR: parentTmp,
          TEMP: parentTmp,
          TMP: parentTmp,
          NODE_OPTIONS: preloadOption,
          SUPERMAN_STRYKER_WORKER_TMP_ROOT: workerRoot,
          ...extraEnv,
        },
      },
    );
    assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
    return JSON.parse(res.stdout.trim()) as {
      tmpdir: string;
      envTmpdir: string;
      envTemp: string;
      envTmp: string;
      isolated: string | null;
      exists: boolean;
    };
  };

  const worker1 = probeWorker({ STRYKER_MUTATOR_WORKER: "1" });
  const worker2 = probeWorker({ STRYKER_MUTATOR_WORKER: "2" });
  const nestedOverride = probeWorker({
    STRYKER_MUTATOR_WORKER: "1",
    SUPERMAN_STRYKER_WORKER_ISOLATED: "1",
    TMPDIR: "/tmp/custom-child-override",
  });
  const invalidWorker = probeWorker({ STRYKER_MUTATOR_WORKER: "../escape" });
  const noWorker = probeWorker({});

  assert.equal(worker1.exists, true);
  assert.equal(worker2.exists, true);
  assert.equal(worker1.envTmpdir, join(workerRoot, "worker-1"));
  assert.equal(worker2.envTmpdir, join(workerRoot, "worker-2"));
  assert.notEqual(worker1.envTmpdir, worker2.envTmpdir);
  assert.notEqual(worker1.envTmpdir, parentTmp);
  assert.equal(worker1.envTemp, worker1.envTmpdir);
  assert.equal(worker1.envTmp, worker1.envTmpdir);
  assert.equal(worker1.isolated, "1");
  assert.equal(nestedOverride.envTmpdir, "/tmp/custom-child-override");
  assert.equal(invalidWorker.envTmpdir, parentTmp);
  assert.equal(invalidWorker.isolated, null);
  assert.equal(noWorker.envTmpdir, parentTmp);
  assert.equal(noWorker.isolated, null);
});

test("Deno qualityGate whole-scope G6 accepts zero-mutant files omitted from Stryker report.files while refusing extra files, counter mismatches, and zero-mutant critical campaign files", (t) => {
  const { strykerVer, tsVer, vitestVer, excludedMutations } = qualityToolVersions();
  const srcA = "export function ok(x: number) { return x > 0; }\n";
  const srcTypes = "export type Marker = { readonly id: string };\n";
  const repo = qualityFixture(
    t,
    {
      "src/a.ts": srcA,
      "src/types.ts": srcTypes,
      "test/a.test.ts": "export {};\n",
    },
    {
      extraPolicies: {
        ".superman/ci/critical-campaign.json": JSON.stringify({ version: 1, root: "src", groups: [] }),
      },
    },
  );
  const baseSha = repo.git("rev-parse", "origin/main").trim();
  const headSha = repo.git("rev-parse", "HEAD").trim();
  const modeFile = join(repo.root, ".git/zero-mutant-mode.txt");

  writeFakePnpm(
    repo,
    `if (args[1] === "vitest" && args.includes("--version")) { console.log("vitest/" + ${JSON.stringify(vitestVer)} + " darwin-arm64"); process.exit(0); }
if (args[1] === "tsc" && args.includes("--version")) { console.log("Version " + ${JSON.stringify(tsVer)}); process.exit(0); }
if (args[1] === "stryker" && args.includes("--version")) { console.log(${JSON.stringify(strykerVer)}); process.exit(0); }
if (args[1] === "stryker") {
  const mode = fs.existsSync(${JSON.stringify(modeFile)}) ? fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim() : "ok";
  const mutateIdx = args.indexOf("--mutate");
  const mutateArg = mutateIdx >= 0 ? args[mutateIdx + 1].split(",") : ["src/a.ts", "src/types.ts"];
  const files = {
    "src/a.ts": {
      language: "typescript",
      source: ${JSON.stringify(srcA)},
      mutants: [{ id: "1", mutatorName: "ConditionalExpression", replacement: "true", status: "Killed", location: { start: { line: 1, column: 40 }, end: { line: 1, column: 45 } }, killedBy: ["t1"], coveredBy: ["t1"], testsCompleted: 1, duration: 2 }],
    },
  };
  if (mode === "extra") {
    files["src/extra.ts"] = { language: "typescript", source: "export const extra = 1;\\n", mutants: [] };
  }
  const rep = {
    schemaVersion: "1.0",
    projectRoot: fs.realpathSync(process.cwd()),
    framework: { name: "StrykerJS", version: ${JSON.stringify(strykerVer)}, dependencies: { typescript: ${JSON.stringify(tsVer)} } },
    config: { inPlace: true, force: true, incremental: false, dryRunOnly: false, testRunner: "vitest", mutate: mutateArg, mutator: { excludedMutations: ${JSON.stringify(excludedMutations)} } },
    thresholds: { high: 80, low: 60, break: null },
    testFiles: { "test/a.test.ts": { tests: [{ id: "t1", name: "ok" }] } },
    files,
  };
  fs.mkdirSync(".superman-ci", { recursive: true });
  fs.writeFileSync(".superman-ci/mutation.json", JSON.stringify(rep));
  const instFiles = mode === "badCount" ? 1 : 2;
  console.log(\`Instrumented \${instFiles} source file(s) with 1 mutant(s)\`);
  process.exit(0);
}
process.exit(1);`,
  );

  // Add a campaign variant on a second commit targeting src/types.ts to confirm zero-mutant critical files fail closed.
  const campaign = JSON.parse(readFileSync(join(repo.root, ".superman/ci/critical-campaign.json"), "utf8"));
  campaign.groups = [
    {
      id: "types-span",
      case: "test/a.test.ts",
      name: "types must not silently drop",
      platform: "canonical-linux-x64",
      spans: [{ module: "types.ts", anchor: "Marker", faults: [] }],
    },
  ];
  repo.write(".superman/ci/critical-campaign.json", JSON.stringify(campaign));
  const headWithCampaign = repo.commit();

  const out = runQualityDriver(
    t,
    repo.root,
    `import { writeFileSync } from "node:fs";
const baseEnv = { ...Deno.env.toObject(), HEAD_REF: "ticket/demo-01" };
writeFileSync(${JSON.stringify(modeFile)}, "ok");
out.ok = await run(() => qualityGate("G6", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSha)}, baseEnv));
writeFileSync(${JSON.stringify(modeFile)}, "extra");
out.extra = await run(() => qualityGate("G6", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSha)}, baseEnv));
writeFileSync(${JSON.stringify(modeFile)}, "badCount");
out.badCount = await run(() => qualityGate("G6", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headSha)}, baseEnv));
writeFileSync(${JSON.stringify(modeFile)}, "ok");
out.criticalOmitted = await run(() => qualityGate("G6", ${JSON.stringify(repo.root)}, ${JSON.stringify(baseSha)}, ${JSON.stringify(headWithCampaign)}, baseEnv));
`,
    { HEAD_REF: "ticket/demo-01" },
  );

  const okRes = out.ok as {
    ok: boolean;
    value?: { status: string; metrics?: { totalMutants: number } };
    error?: string;
  };
  assert.equal(okRes.ok, true, `zero-mutant type-only file must pass whole-scope G6: ${JSON.stringify(okRes)}`);
  assert.equal(okRes.value?.status, "pass");
  assert.equal(okRes.value?.metrics?.totalMutants, 1);

  assert.match(
    String((out.extra as { error?: string }).error),
    /unknown Stryker schema or mismatched execution\/scope/u,
  );
  assert.match(
    String((out.badCount as { error?: string }).error),
    /zero mutants or inconsistent Stryker instrumented counters/u,
  );
  assert.match(
    String((out.criticalOmitted as { error?: string }).error),
    /critical campaign file src\/types\.ts produced zero Stryker mutants/u,
  );
});
