// Process suite covering remaining operational branches in `.superman/deno-bootstrap/{direct-gates,raw-gates,replay}.ts`.
//
// Drives the pinned Deno runtime over isolated temporary fixtures with fake
// tools and `mkdtempSync` roots, forwarding `DENO_COVERAGE_DIR` and `DENO_DIR`.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { fixture, fixtureEnvironment, interceptPnpm, missingSymbol, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const denoRoot = realpathSync(join(repository, ".superman/deno-bootstrap"));
const rawEntry = join(denoRoot, "raw-gates.ts");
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

function runDeno(
  repo: { root: string },
  args: string[],
  branch: string,
  extra: Record<string, string | undefined> = {},
) {
  const receiptPath = join(repo.root, ".git", "receipt-deno-direct.json");
  rmSync(receiptPath, { force: true });
  const hasReceiptArg = args.includes("--receipt");
  const fullArgs = hasReceiptArg ? args : [...args, "--receipt", receiptPath];
  const res = runOwned(explicitDeno(), ["run", ...denoProfile(), rawEntry, ...fullArgs], {
    cwd: repo.root,
    env: {
      ...isolated,
      PATH: `${join(repo.root, ".tools")}${delimiter}${isolated.PATH}`,
      HEAD_REF: branch,
      NODE_TEST_CONTEXT: undefined,
      SUPERMAN_DENO_BIN: explicitDeno(),
      ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
      ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
      ...extra,
    },
    encoding: "utf8",
    shell: false,
    timeout: 120_000,
  });
  assert.ifError(res.error);
  const actualReceipt = hasReceiptArg ? args[args.indexOf("--receipt") + 1] : receiptPath;
  let receipt: Record<string, unknown> | undefined;
  if (actualReceipt && existsSync(actualReceipt)) {
    try {
      receipt = JSON.parse(readFileSync(actualReceipt, "utf8")) as Record<string, unknown>;
    } catch {
      receipt = undefined;
    }
  }
  return {
    status: res.status,
    output: `${res.stdout}${res.stderr}`,
    receipt,
  };
}

function bootstrapJson(repo: { root: string }) {
  return JSON.parse(readFileSync(join(repo.root, ".superman/ci/bootstrap.json"), "utf8"));
}

function writeTrivyFake(repo: { root: string }, body: string): string {
  const bin = join(repo.root, ".tools/trivy");
  writeFileSync(bin, `#!${process.execPath}\n${body}\n`, { mode: 0o755 });
  return bin;
}

function writeFakePnpm(repo: { root: string }, handler: string): void {
  const path = join(repo.root, ".tools/pnpm");
  rmSync(path, { force: true });
  writeFileSync(
    path,
    `#!${process.execPath}\nconst args = process.argv.slice(2);\nif (args.join(" ") === "--version") { console.log("12.29.0"); process.exit(0); }\n${handler}\n`,
    { mode: 0o755 },
  );
}

test("Deno direct-gates enforces bootstrap config, tool pins, G7 skill locks, G2 pins, and stagePolicy validation", async (t) => {
  // Invalid bootstrap schema
  const badSchema = fixture(t, "spec/direct");
  badSchema.write(".superman/ci/bootstrap.json", JSON.stringify({ ...bootstrapJson(badSchema), version: 2 }));
  badSchema.commit();
  const rSchema = runDeno(badSchema, ["--gate", "G7"], "spec/direct");
  assert.equal(rSchema.status, 1, rSchema.output);
  assert.match(rSchema.output, /Invalid bootstrap tool\/test policy/u);

  // Node pin mismatch, TSRS_FAST set, pnpm pin mismatch
  const badPins = fixture(t, "spec/direct");
  const p = bootstrapJson(badPins);
  p.tools.node = "999";
  badPins.write(".superman/ci/bootstrap.json", JSON.stringify(p));
  badPins.commit();
  assert.match(runDeno(badPins, ["--gate", "G7"], "spec/direct").output, /Node pin mismatch/u);

  const fastEnv = fixture(t, "spec/direct");
  fastEnv.commit();
  assert.match(
    runDeno(fastEnv, ["--gate", "G7"], "spec/direct", { TSRS_FAST: "1" }).output,
    /TSRS_FAST must be unset/u,
  );

  const badPnpm = fixture(t, "spec/direct");
  const bp = bootstrapJson(badPnpm);
  bp.tools.pnpm = "0.0.0";
  badPnpm.write(".superman/ci/bootstrap.json", JSON.stringify(bp));
  badPnpm.commit();
  assert.match(runDeno(badPnpm, ["--gate", "G7"], "spec/direct").output, /pnpm pin expected 0\.0\.0/u);

  // G7: superman.lock.json and .claude/settings.json (selected vs unrelated)
  const lockRepo = fixture(t, "spec/direct");
  lockRepo.write("superman.lock.json", "{}\n");
  lockRepo.commit();
  assert.match(runDeno(lockRepo, ["--gate", "G7"], "spec/direct").output, /active skill lock\/catalog/u);

  const claudeSelected = fixture(t, "spec/direct");
  claudeSelected.write(".claude/settings.json", JSON.stringify({ enabledPlugins: { "superman@reviewed": true } }));
  claudeSelected.commit();
  assert.match(runDeno(claudeSelected, ["--gate", "G7"], "spec/direct").output, /active skill lock\/catalog/u);

  const claudeUnrelated = fixture(t, "spec/direct");
  claudeUnrelated.write(".claude/settings.json", JSON.stringify({ enabledPlugins: { "other@plugin": true } }));
  claudeUnrelated.commit();
  const rUnrel = runDeno(claudeUnrelated, ["--gate", "G7"], "spec/direct");
  assert.equal(rUnrel.status, 0, rUnrel.output);
  assert.equal(rUnrel.receipt?.results?.[0]?.status, "n/a");

  // G2: tsrs/typescript mismatch and product source without test suite
  const tsrsMismatch = fixture(t, "spec/direct");
  const tm = bootstrapJson(tsrsMismatch);
  tm.tools.tsrs = "0.20.1-ts0.0.0";
  tsrsMismatch.write(".superman/ci/bootstrap.json", JSON.stringify(tm));
  tsrsMismatch.commit();
  assert.match(runDeno(tsrsMismatch, ["--gate", "G2"], "spec/direct").output, /tsrs pin expected/u);

  const noTestProd = fixture(t, "spec/direct");
  noTestProd.commit();
  assert.match(
    runDeno(noTestProd, ["--gate", "G2"], "spec/direct").output,
    /product source exists without a test suite/u,
  );

  // Direct module assertions for stagePolicy, assertFullStage, mutationLane, G5/G6 refusal, unknown gate, deno version error
  const driverDir = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-direct-drv-")));
  t.after(() => rmSync(driverDir, { recursive: true, force: true }));
  const driver = join(driverDir, "driver.ts");
  const directUrl = pathToFileURL(join(denoRoot, "direct-gates.ts")).href;
  const stageRepo = fixture(t, "spec/direct");
  assert.equal(existsSync(join(stageRepo.root, ".superman/ci/quality.ts")), false);
  stageRepo.write(".superman/deno-bootstrap/quality.ts", "export {};\n");
  stageRepo.commit();
  const fallbackRepo = fixture(t, "spec/direct");
  fallbackRepo.write(".superman/ci/quality.ts", "export {};\n");
  fallbackRepo.commit();
  writeFileSync(
    driver,
    `import { assertFullStage, directGate, mutationLane, stagePolicy } from ${JSON.stringify(directUrl)};
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const root = ${JSON.stringify(stageRepo.root)};
const fallbackRoot = ${JSON.stringify(fallbackRepo.root)};
const catchMsg = async (fn: () => unknown) => {
  try { await fn(); return "ok"; } catch (e) { return e instanceof Error ? e.message : String(e); }
};
const lanes = [mutationLane("nightly"), mutationLane("scoped"), mutationLane("ci")];
const missingDecl = await catchMsg(() => stagePolicy(root, "pre-pr"));
const fallbackDecl = stagePolicy(fallbackRoot, "pre-pr");
const setStages = (stages: Record<string, unknown>) => {
  const p = JSON.parse(readFileSync(join(root, ".superman/ci/bootstrap.json"), "utf8"));
  p.stages = stages;
  writeFileSync(join(root, ".superman/ci/bootstrap.json"), JSON.stringify(p));
};
setStages({ bad: { gates: [], feedback: "full", scope: "full" } });
const badGates = await catchMsg(() => stagePolicy(root, "bad"));
setStages({ bad: { gates: ["G1"], feedback: "bogus", scope: "full" } });
const badFeedback = await catchMsg(() => stagePolicy(root, "bad"));
setStages({ bad: { gates: ["G1"], feedback: "partial", scope: "bogus" } });
const badScope = await catchMsg(() => stagePolicy(root, "bad"));
setStages({ bad: { gates: ["G1","G2","G3","G4","G5","G6","G7","G8","G9","G10","G11"], feedback: "partial", scope: "staged" } });
const partialAll = await catchMsg(() => stagePolicy(root, "bad"));
const fullMissing = await catchMsg(() => assertFullStage("ci", { gates: ["G1"], feedback: "full", declared: true, scope: "full" }));
const fullDup = await catchMsg(() => assertFullStage("ci", { gates: ["G1","G2","G3","G4","G5","G6","G7","G8","G9","G10","G11","G1"], feedback: "full", declared: true, scope: "full" }));
const g5Direct = await catchMsg(() => directGate("G5", { root, baseSha: "0".repeat(40), headSha: "0".repeat(40), branch: "spec/direct", env: Deno.env.toObject(), tools: {} }));
const unknownDirect = await catchMsg(() => directGate("G99", { root, baseSha: "0".repeat(40), headSha: "0".repeat(40), branch: "spec/direct", env: Deno.env.toObject(), tools: {} }));
console.log(JSON.stringify({ lanes, missingDecl, fallbackDecl, badGates, badFeedback, badScope, partialAll, fullMissing, fullDup, g5Direct, unknownDirect }));
`,
  );
  const dRes = runOwned(explicitDeno(), ["run", ...denoProfile(), driver], {
    cwd: stageRepo.root,
    env: {
      ...isolated,
      PATH: `${join(stageRepo.root, ".tools")}${delimiter}${isolated.PATH}`,
      ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
      ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
    },
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  assert.equal(dRes.status, 0, `${dRes.stdout}${dRes.stderr}`);
  const parsed = JSON.parse(dRes.stdout.trim().split("\n").at(-1) ?? "") as Record<string, unknown>;
  assert.deepEqual(parsed.lanes, ["corpus", "full", "pull-request"]);
  assert.match(String(parsed.missingDecl), /has no declared inventory/u);
  assert.deepEqual(
    {
      declared: (parsed.fallbackDecl as { declared: boolean }).declared,
      feedback: (parsed.fallbackDecl as { feedback: string }).feedback,
      scope: (parsed.fallbackDecl as { scope: string }).scope,
    },
    { declared: false, feedback: "partial", scope: "full" },
  );
  assert.match(String(parsed.badGates), /invalid gate inventory/u);
  assert.match(String(parsed.badFeedback), /invalid feedback kind/u);
  assert.match(String(parsed.badScope), /invalid scope/u);
  assert.match(String(parsed.partialAll), /declared partial but runs every gate/u);
  assert.match(String(parsed.fullMissing), /omits G2/u);
  assert.match(String(parsed.fullDup), /names a gate more than once/u);
  assert.match(String(parsed.g5Direct), /dispatched by the driver/u);
  assert.match(String(parsed.unknownDirect), /Unknown direct raw gate: G99/u);
});

test("Deno direct-gates G11 Trivy enforces pin, JSON validity, CreatedAt freshness, findings, nonzero status, and env isolation", (t) => {
  const repo = fixture(t, "spec/trivy");
  repo.commit();

  // Wrong Trivy version
  const badVer = writeTrivyFake(repo, 'console.log("Version: 0.0.0");');
  assert.match(
    runDeno(repo, ["--gate", "G11"], "spec/trivy", { TRIVY_BIN: badVer }).output,
    /Trivy pin expected 0\.77\.0/u,
  );

  // Unreadable JSON
  const badJson = writeTrivyFake(
    repo,
    'if (process.argv.includes("--version")) console.log("Version: 0.77.0"); else console.log("not json");',
  );
  assert.match(
    runDeno(repo, ["--gate", "G11"], "spec/trivy", { TRIVY_BIN: badJson }).output,
    /no readable JSON report/u,
  );

  // Missing CreatedAt
  const noCreated = writeTrivyFake(
    repo,
    'if (process.argv.includes("--version")) console.log("Version: 0.77.0"); else console.log(JSON.stringify({ Results: [] }));',
  );
  assert.match(
    runDeno(repo, ["--gate", "G11"], "spec/trivy", { TRIVY_BIN: noCreated }).output,
    /carries no creation identity/u,
  );

  // Stale CreatedAt
  const stale = writeTrivyFake(
    repo,
    'if (process.argv.includes("--version")) console.log("Version: 0.77.0"); else console.log(JSON.stringify({ CreatedAt: "2020-01-01T00:00:00Z", Results: [] }));',
  );
  assert.match(runDeno(repo, ["--gate", "G11"], "spec/trivy", { TRIVY_BIN: stale }).output, /Trivy report is stale/u);

  // Findings reported
  const findings = writeTrivyFake(
    repo,
    'if (process.argv.includes("--version")) console.log("Version: 0.77.0"); else { console.log(JSON.stringify({ CreatedAt: new Date().toISOString(), Results: [null, { Vulnerabilities: [{ Severity: "HIGH" }] }] })); process.exit(1); }',
  );
  assert.match(
    runDeno(repo, ["--gate", "G11"], "spec/trivy", { TRIVY_BIN: findings }).output,
    /reported 1 HIGH\/CRITICAL finding/u,
  );

  // Clean JSON with nonzero status
  const nonzero = writeTrivyFake(
    repo,
    'if (process.argv.includes("--version")) console.log("Version: 0.77.0"); else { console.log(JSON.stringify({ CreatedAt: new Date().toISOString(), Results: [] })); process.exit(2); }',
  );
  assert.match(runDeno(repo, ["--gate", "G11"], "spec/trivy", { TRIVY_BIN: nonzero }).output, /trivy fs failed/u);

  // Passing via PATH fallback (TRIVY_BIN unset) with TRIVY_ env stripped (TRIVY_CACHE_DIR preserved)
  const trivyCache = join(repo.root, "trivy-cache");
  writeTrivyFake(
    repo,
    `if (process.argv.includes("--version")) console.log("Version: 0.77.0"); else { if (process.env.TRIVY_SKIP_DIRS || process.env.TRIVY_CACHE_DIR !== ${JSON.stringify(trivyCache)}) process.exit(9); console.log(JSON.stringify({ CreatedAt: new Date().toISOString(), Results: [] })); }`,
  );
  const pass = runDeno(repo, ["--gate", "G11"], "spec/trivy", {
    TRIVY_BIN: undefined,
    TRIVY_SKIP_DIRS: ".",
    TRIVY_CACHE_DIR: trivyCache,
  });
  assert.equal(pass.status, 0, pass.output);
});

test("Deno direct-gates G3 Knip and G10 Biome validate schemas, reports, findings, advisory cohorts, and errors", (t) => {
  // G3 Knip cases
  const knipRepo = fixture(t, "spec/knip");
  knipRepo.git("switch", "--quiet", "main");
  knipRepo.write("src/entry.ts", "export const e = 1;\n");
  knipRepo.write("src/unused.ts", "export const u = 2;\n");
  knipRepo.commit();
  knipRepo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  knipRepo.git("switch", "--quiet", "-C", "spec/knip");
  knipRepo.write("knip.json", JSON.stringify({ entry: [123], project: ["src/**/*.ts"] }));
  knipRepo.commit();
  assert.match(runDeno(knipRepo, ["--gate", "G3"], "spec/knip").output, /Invalid declared Knip entry pattern list/u);

  knipRepo.write("knip.json", JSON.stringify({ entry: ["src/absent.ts"], project: ["src/**/*.ts"] }));
  knipRepo.commit();
  assert.match(runDeno(knipRepo, ["--gate", "G3"], "spec/knip").output, /declared Knip entry does not resolve/u);

  knipRepo.write("knip.json", JSON.stringify({ entry: ["src/entry.ts"], project: ["src/**/*.ts"] }));
  knipRepo.commit();

  writeFakePnpm(
    knipRepo,
    'if (args[1] === "knip" && args.includes("--version")) { console.log("6.56.0"); process.exit(0); } console.log("not json");',
  );
  assert.match(runDeno(knipRepo, ["--gate", "G3"], "spec/knip").output, /knip produced no readable report/u);

  writeFakePnpm(
    knipRepo,
    'if (args[1] === "knip" && args.includes("--version")) { console.log("6.56.0"); process.exit(0); } console.log(JSON.stringify({ issues: [{ files: [{ name: "src/unused.ts" }] }] })); process.exit(1);',
  );
  assert.match(
    runDeno(knipRepo, ["--gate", "G3"], "spec/knip").output,
    /not a member of the dependency model: src\/unused\.ts/u,
  );

  writeFakePnpm(
    knipRepo,
    'if (args[1] === "knip" && args.includes("--version")) { console.log("6.56.0"); process.exit(0); } console.log(JSON.stringify({ issues: [{ file: "src/entry.ts", exports: [{ name: "e" }] }] })); process.exit(1);',
  );
  assert.match(runDeno(knipRepo, ["--gate", "G3"], "spec/knip").output, /knip reported 1 issue/u);

  writeFakePnpm(
    knipRepo,
    'if (args[1] === "knip" && args.includes("--version")) { console.log("6.56.0"); process.exit(0); } console.log(JSON.stringify({ issues: [] })); process.exit(2);',
  );
  assert.match(runDeno(knipRepo, ["--gate", "G3"], "spec/knip").output, /knip --no-progress --reporter json failed/u);

  // G10 Biome cases
  const biomeRepo = fixture(t, "spec/biome");
  const bp = bootstrapJson(biomeRepo);
  bp.quality = { advisories: { cognitiveComplexity: 15, functionLines: 100, parameters: 5 } };
  biomeRepo.write(".superman/ci/bootstrap.json", JSON.stringify(bp));
  const validBiome = () => ({
    linter: {
      rules: {
        suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
        complexity: {
          noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
          noExcessiveLinesPerFunction: {
            level: "info",
            options: { maxLines: 100, skipBlankLines: false, skipIifes: false },
          },
          useMaxParams: { level: "info", options: { max: 5 } },
        },
      },
    },
  });

  // Policy refusals
  const badSusp = validBiome();
  badSusp.linter.rules.suspicious.noExplicitAny = "warn";
  biomeRepo.write("biome.json", JSON.stringify(badSusp));
  biomeRepo.commit();
  assert.match(runDeno(biomeRepo, ["--gate", "G10"], "spec/biome").output, /noExplicitAny must be an error/u);

  const missingAdvRule = validBiome();
  delete (missingAdvRule.linter.rules.complexity as Record<string, unknown>).useMaxParams;
  biomeRepo.write("biome.json", JSON.stringify(missingAdvRule));
  biomeRepo.commit();
  assert.match(
    runDeno(biomeRepo, ["--gate", "G10"], "spec/biome").output,
    /advisory rule useMaxParams is not declared/u,
  );

  const errAdv = validBiome();
  errAdv.linter.rules.complexity.useMaxParams.level = "error";
  biomeRepo.write("biome.json", JSON.stringify(errAdv));
  biomeRepo.commit();
  assert.match(runDeno(biomeRepo, ["--gate", "G10"], "spec/biome").output, /must stay advisory/u);

  const badSev = validBiome();
  badSev.linter.rules.complexity.useMaxParams.level = "off";
  biomeRepo.write("biome.json", JSON.stringify(badSev));
  biomeRepo.commit();
  assert.match(runDeno(biomeRepo, ["--gate", "G10"], "spec/biome").output, /unsupported severity off/u);

  const badThresh = validBiome();
  badThresh.linter.rules.complexity.useMaxParams.options.max = 9;
  biomeRepo.write("biome.json", JSON.stringify(badThresh));
  biomeRepo.commit();
  assert.match(runDeno(biomeRepo, ["--gate", "G10"], "spec/biome").output, /threshold must stay 5/u);

  const badCount = validBiome();
  badCount.linter.rules.complexity.noExcessiveLinesPerFunction.options.skipBlankLines = true;
  biomeRepo.write("biome.json", JSON.stringify(badCount));
  biomeRepo.commit();
  assert.match(runDeno(biomeRepo, ["--gate", "G10"], "spec/biome").output, /counting semantics skipBlankLines/u);

  // Report parsing, cohorts, errors, nonzero exit
  biomeRepo.write("biome.json", JSON.stringify(validBiome()));
  biomeRepo.commit();

  writeFakePnpm(
    biomeRepo,
    'if (args[1] === "biome" && args.includes("--version")) { console.log("Version: 2.6.11"); process.exit(0); } console.log("not json");',
  );
  assert.match(runDeno(biomeRepo, ["--gate", "G10"], "spec/biome").output, /Biome produced no readable report/u);

  writeFakePnpm(
    biomeRepo,
    'if (args[1] === "biome" && args.includes("--version")) { console.log("Version: 2.6.11"); process.exit(0); } console.log(JSON.stringify({ diagnostics: [{ severity: "error", category: "lint/suspicious/noExplicitAny", location: { path: "src/a.ts" }, message: "no any" }] })); process.exit(1);',
  );
  assert.match(runDeno(biomeRepo, ["--gate", "G10"], "spec/biome").output, /1 correctness error/u);

  writeFakePnpm(
    biomeRepo,
    'if (args[1] === "biome" && args.includes("--version")) { console.log("Version: 2.6.11"); process.exit(0); } console.log(JSON.stringify({ diagnostics: [] })); process.exit(2);',
  );
  assert.match(runDeno(biomeRepo, ["--gate", "G10"], "spec/biome").output, /biome ci failed \(2\)/u);

  writeFakePnpm(
    biomeRepo,
    'if (args[1] === "biome" && args.includes("--version")) { console.log("Version: 2.6.11"); process.exit(0); } console.log(JSON.stringify({ diagnostics: [{ severity: "info", category: "lint/complexity/useMaxParams", location: { path: "src/a.ts" } }, { severity: "info", category: "lint/complexity/useMaxParams", location: { path: ".superman/a.ts" } }, { severity: "info", category: "lint/complexity/useMaxParams", location: { path: "test/a.test.ts" } }, { severity: "info", category: "lint/complexity/useMaxParams", location: { path: "misc/a.ts" } }] }));',
  );
  const advPass = runDeno(biomeRepo, ["--gate", "G10"], "spec/biome");
  assert.equal(advPass.status, 0, advPass.output);
  assert.equal(advPass.receipt?.results?.[0]?.advisories?.total, 4);

  // Missing advisories declaration
  const noAdv = bootstrapJson(biomeRepo);
  delete noAdv.quality;
  biomeRepo.write(".superman/ci/bootstrap.json", JSON.stringify(noAdv));
  biomeRepo.commit();
  assert.match(runDeno(biomeRepo, ["--gate", "G10"], "spec/biome").output, /advisory calibration is not declared/u);
});

test("Deno raw-gates enforces receipt safety, CI H/B/M evidence, branch kinds, stage selectors, and input mutation", (t) => {
  const repo = fixture(t, "spec/raw");
  repo.commit();

  // Bad receipt destinations refused; nested non-existent .superman-ci subdir allowed
  assert.match(
    runDeno(repo, ["--gate", "G9", "--receipt", join(repo.root, "src/value.ts")], "spec/raw").output,
    /Receipt cannot overwrite/u,
  );
  const nestedReceipt = join(repo.root, ".superman-ci/nested/deep/r.json");
  const nestedRes = runDeno(repo, ["--gate", "G9", "--receipt", nestedReceipt], "spec/raw");
  assert.equal(nestedRes.status, 0, nestedRes.output);
  assert.equal(existsSync(nestedReceipt), true);
  rmSync(join(repo.root, ".superman-ci"), { recursive: true, force: true });

  // Unknown stage & unknown gate
  assert.match(runDeno(repo, ["--stage", "bogus"], "spec/raw").output, /Unknown raw stage selector/u);
  assert.match(runDeno(repo, ["--gate", "G99"], "spec/raw").output, /Unknown raw gate selector/u);

  // Divergent pre-pr vs ci full stages
  const divRepo = fixture(t, "spec/raw");
  const dp = bootstrapJson(divRepo);
  const all11 = ["G1", "G2", "G3", "G4", "G5", "G6", "G7", "G8", "G9", "G10", "G11"];
  dp.stages = {
    "pre-pr": { gates: all11, feedback: "full", scope: "full" },
    ci: { gates: [...all11].reverse(), feedback: "full", scope: "full" },
  };
  divRepo.write(".superman/ci/bootstrap.json", JSON.stringify(dp));
  divRepo.commit();
  assert.match(runDeno(divRepo, ["--stage", "pre-pr"], "spec/raw").output, /must declare one gate inventory/u);

  // CI H/B/M identity checks (missing event, missing PR, mismatched sha/base/ref/github_sha, non-merge head, bad merge_commit_sha)
  const ciRepo = fixture(t, "spec/ci-hbm");
  ciRepo.write("README.md", "proposed\n");
  const head = ciRepo.commit();
  ciRepo.git("switch", "--quiet", "main");
  ciRepo.write("base.md", "base advance\n");
  const base = ciRepo.commit();
  ciRepo.git("update-ref", "refs/remotes/origin/main", base);
  ciRepo.git("merge", "--quiet", "--no-ff", "-m", "merge", "spec/ci-hbm");
  const merge = ciRepo.git("rev-parse", "HEAD").trim();
  const eventPath = join(ciRepo.root, ".git/event.json");

  assert.match(
    runDeno(ciRepo, ["--gate", "G9"], "spec/ci-hbm", { GITHUB_ACTIONS: "true", GITHUB_EVENT_NAME: "push" }).output,
    /missing CI pull-request identity evidence/u,
  );
  writeFileSync(eventPath, JSON.stringify({}));
  assert.match(
    runDeno(ciRepo, ["--gate", "G9"], "spec/ci-hbm", {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: merge,
    }).output,
    /pull_request evidence missing/u,
  );
  writeFileSync(
    eventPath,
    JSON.stringify({ pull_request: { head: { sha: "bad", ref: "spec/other" }, base: { sha: "0".repeat(40) } } }),
  );
  assert.match(
    runDeno(ciRepo, ["--gate", "G9"], "spec/ci-hbm", {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: head,
    }).output,
    /CI H\/B\/M identity mismatch/u,
  );
  writeFileSync(
    eventPath,
    JSON.stringify({
      pull_request: { head: { sha: head, ref: "spec/ci-hbm" }, base: { sha: base }, merge_commit_sha: "bad-merge" },
    }),
  );
  assert.match(
    runDeno(ciRepo, ["--gate", "G9"], "spec/ci-hbm", {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      GITHUB_SHA: merge,
    }).output,
    /merge_commit_sha=bad-merge is not a commit id/u,
  );

  // Branch kinds in G9: chore/wiki-*, knowledge ticket, invalid HEAD_REF, missing ticket
  const choreRepo = fixture(t, "chore/wiki-notes");
  choreRepo.commit();
  assert.equal(runDeno(choreRepo, ["--gate", "G9"], "chore/wiki-notes").receipt?.results?.[0]?.reason, "chore-kind");

  const knowRepo = fixture(t, "ticket/demo-01", "knowledge");
  knowRepo.commit();
  assert.equal(
    runDeno(knowRepo, ["--gate", "G9"], "ticket/demo-01").receipt?.results?.[0]?.reason,
    "knowledge-only ticket",
  );

  // Mutating input during gate run fails inputIntegrity post-check
  const mutRepo = fixture(t, "spec/mut");
  mutRepo.commit();
  writeFakePnpm(mutRepo, `if (args[0] === "--version") { console.log("12.29.0"); process.exit(0); }`);
  const mutTrivy = writeTrivyFake(
    mutRepo,
    `import fs from "node:fs"; if (process.argv.includes("--version")) console.log("Version: 0.77.0"); else { fs.writeFileSync(${JSON.stringify(join(mutRepo.root, "src/value.ts"))}, "export const value = 999;\\n"); console.log(JSON.stringify({ CreatedAt: new Date().toISOString(), Results: [] })); }`,
  );
  const mutRes = runDeno(mutRepo, ["--gate", "G11"], "spec/mut", { TRIVY_BIN: mutTrivy });
  assert.equal(mutRes.status, 1, mutRes.output);
  assert.match(mutRes.output, /Inputs changed during raw checks/u);
});

test("Deno replay enforces policy immutability, pins, report/completion integrity, and red-to-green outcomes", (t) => {
  // Invalid bootstrap config on base
  const badCfg = fixture(t, "ticket/demo-01");
  badCfg.git("switch", "--quiet", "main");
  const bp = bootstrapJson(badCfg);
  bp.version = 2;
  badCfg.write(".superman/ci/bootstrap.json", JSON.stringify(bp));
  badCfg.commit();
  badCfg.git("update-ref", "refs/remotes/origin/main", "HEAD");
  badCfg.git("switch", "--quiet", "-C", "ticket/demo-01");
  missingSymbol(badCfg);
  badCfg.commit();
  assert.match(runDeno(badCfg, ["--gate", "G9"], "ticket/demo-01").output, /G9: invalid bootstrap configuration/u);

  // Changed policy input (tsconfig.json) on candidate
  const changedPol = fixture(t, "ticket/demo-01");
  changedPol.write("tsconfig.json", "{}\n");
  missingSymbol(changedPol);
  changedPol.commit();
  assert.match(
    runDeno(changedPol, ["--gate", "G9"], "ticket/demo-01").output,
    /G9: reviewed policy input missing, aliased or changed|G4: ticket PRs may not touch protected paths/u,
  );

  // Symlinked test-support input
  const linkSupport = fixture(t, "ticket/demo-01");
  linkSupport.write("real.txt", "x\n");
  mkdirSync(join(linkSupport.root, "test"), { recursive: true });
  symlinkSync("../real.txt", join(linkSupport.root, "test/link.ts"));
  missingSymbol(linkSupport);
  linkSupport.commit();
  assert.match(
    runDeno(linkSupport, ["--gate", "G9"], "ticket/demo-01").output,
    /test-support inputs must be regular files/u,
  );

  // No regression on approved base (test passes on both base and candidate)
  const noReg = fixture(t, "ticket/demo-01");
  noReg.write(
    "test/pass.test.ts",
    'import { expect, test } from "vitest"; import { value } from "../src/value.ts"; test("already passes", () => expect(value).toBe(0));\n',
  );
  noReg.commit();
  assert.match(
    runDeno(noReg, ["--gate", "G9"], "ticket/demo-01").output,
    /G9: no behavior regression on approved base/u,
  );

  // Candidate test fails
  const candFail = fixture(t, "ticket/demo-01");
  candFail.write(
    "test/fail.test.ts",
    'import { expect, test } from "vitest"; import { value } from "../src/value.ts"; test("always fails", () => expect(value).toBe(999));\n',
  );
  candFail.commit();
  assert.match(runDeno(candFail, ["--gate", "G9"], "ticket/demo-01").output, /G9: candidate tests failed/u);

  // Intercepted pnpm/vitest failures: noisy stderr, missing completion, bad schema, inconsistent counters
  const makeIntercepted = (after: string) => {
    const repo = fixture(t, "ticket/demo-01");
    repo.write("src/value.ts", "export const value = 1;\n");
    repo.write(
      "test/value.test.ts",
      'import { expect, test } from "vitest"; import { value } from "../src/value.ts"; test("behavior", () => expect(value).toBe(1));\n',
    );
    repo.commit();
    interceptPnpm(repo.root, after);
    return runDeno(repo, ["--gate", "G9"], "ticket/demo-01");
  };

  assert.match(
    makeIntercepted('if (args.includes("vitest")) result.stderr += "noisy warning\\n";').output,
    /stderr\/unhandled error/u,
  );
  assert.match(
    makeIntercepted(
      'if (args.includes("vitest") && process.env.SUPERMAN_REPLAY_COMPLETION) rmSync(process.env.SUPERMAN_REPLAY_COMPLETION, { force: true });',
    ).output,
    /missing completion evidence/u,
  );
  assert.match(
    makeIntercepted(
      'if (args.includes("vitest") && reportPath) writeFileSync(reportPath, JSON.stringify({ bad: true }));',
    ).output,
    /unknown reporter schema/u,
  );
  assert.match(
    makeIntercepted(
      'if (args.includes("vitest") && reportPath) { const r = JSON.parse(readFileSync(reportPath, "utf8")); r.numPendingTests = 1; writeFileSync(reportPath, JSON.stringify(r)); }',
    ).output,
    /inconsistent report counters/u,
  );

  // Direct replayBehavior call for Node pin mismatch & parseNodeVersion error under Deno
  const drvDir = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-replay-drv-")));
  t.after(() => rmSync(drvDir, { recursive: true, force: true }));
  const drv = join(drvDir, "driver.ts");
  const replayUrl = pathToFileURL(join(denoRoot, "replay.ts")).href;
  const pinRepo = fixture(t, "ticket/demo-01");
  pinRepo.git("switch", "--quiet", "main");
  const np = bootstrapJson(pinRepo);
  np.tools.node = "999";
  pinRepo.write(".superman/ci/bootstrap.json", JSON.stringify(np));
  const basePin = pinRepo.commit();
  pinRepo.git("switch", "--quiet", "-C", "ticket/demo-01");
  missingSymbol(pinRepo);
  const headPin = pinRepo.commit();
  writeFileSync(
    drv,
    `import { parseNodeVersion, replayBehavior } from ${JSON.stringify(replayUrl)};
const catchMsg = async (fn: () => unknown) => {
  try { await fn(); return "ok"; } catch (e) { return e instanceof Error ? e.message : String(e); }
};
const badVer = await catchMsg(() => parseNodeVersion("no-version"));
const nodePin = await catchMsg(() => replayBehavior(${JSON.stringify(pinRepo.root)}, ${JSON.stringify(basePin)}, ${JSON.stringify(headPin)}, Deno.env.toObject(), {}, {}));
console.log(JSON.stringify({ badVer, nodePin }));
`,
  );
  const rDrv = runOwned(explicitDeno(), ["run", ...denoProfile(), drv], {
    cwd: pinRepo.root,
    env: {
      ...isolated,
      ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
      ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
    },
    encoding: "utf8",
    shell: false,
    timeout: 60_000,
  });
  assert.equal(rDrv.status, 0, `${rDrv.stdout}${rDrv.stderr}`);
  const dOut = JSON.parse(rDrv.stdout.trim().split("\n").at(-1) ?? "") as Record<string, string>;
  assert.match(dOut.badVer, /did not report a version/u);
  assert.match(dOut.nodePin, /G9: Node pin expected 999/u);
});

test("Deno direct-gates, raw-gates, and replay cover staged scopes, G11 guards, G8/G9 branch guards, and replay errors", (t) => {
  // 1. G11 missing lockfile, .trivyignore refusal, and CI non-linux-x64 delegation
  const tRepo = fixture(t, "spec/trivy-extra");
  tRepo.commit();
  rmSync(join(tRepo.root, "pnpm-lock.yaml"), { force: true });
  tRepo.git("rm", "-q", "pnpm-lock.yaml");
  tRepo.commit();
  assert.match(runDeno(tRepo, ["--gate", "G11"], "spec/trivy-extra").output, /requires the reviewed lockfile/u);
  tRepo.write("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
  tRepo.write(".trivyignore", "CVE-0000-0000\n");
  tRepo.commit();
  tRepo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  assert.match(
    runDeno(tRepo, ["--gate", "G11"], "spec/trivy-extra").output,
    /Trivy ignore\/config files are forbidden/u,
  );

  // 2. raw-gates CLI and branch guards: bad --mutation-lane, G8 n/a on spec, invalid HEAD_REF, missing ticket, unknown Kind, unstaged pre-commit, non-merge CI head
  const rawRepo = fixture(t, "spec/raw-extra");
  rawRepo.commit();
  assert.match(
    runDeno(rawRepo, ["--gate", "G9", "--mutation-lane", "fast"], "spec/raw-extra").output,
    /--mutation-lane is fast or slow, with --gate G6/u,
  );
  const g8Na = runDeno(rawRepo, ["--gate", "G8"], "spec/raw-extra");
  assert.equal(g8Na.status, 0, g8Na.output);
  assert.equal(g8Na.receipt?.results?.[0]?.status, "n/a");

  rawRepo.git("switch", "--quiet", "-c", "weird-branch");
  assert.match(runDeno(rawRepo, ["--gate", "G9"], "weird-branch").output, /Unknown PR kind for branch/u);

  // Pre-commit refuses unstaged changes
  rawRepo.git("switch", "--quiet", "spec/raw-extra");
  const pcCfg = bootstrapJson(rawRepo);
  pcCfg.stages = { "pre-commit": { gates: ["G4", "G10"], feedback: "partial", scope: "staged" } };
  rawRepo.write(".superman/ci/bootstrap.json", JSON.stringify(pcCfg));
  rawRepo.commit();
  rawRepo.write("src/value.ts", "export const value = 999;\n");
  assert.match(runDeno(rawRepo, ["--stage", "pre-commit"], "spec/raw-extra").output, /unstaged changes present/u);
  rawRepo.git("checkout", "--", "src/value.ts");

  // CI pull_request non-merge HEAD refused
  const nonMergeRepo = fixture(t, "spec/non-merge");
  nonMergeRepo.write("README.md", "single parent\n");
  const nmHead = nonMergeRepo.commit();
  const nmBase = nonMergeRepo.git("rev-parse", "origin/main").trim();
  const nmEvent = join(nonMergeRepo.root, ".git/nm-event.json");
  writeFileSync(
    nmEvent,
    JSON.stringify({ pull_request: { head: { sha: nmHead, ref: "spec/non-merge" }, base: { sha: nmBase } } }),
  );
  assert.match(
    runDeno(nonMergeRepo, ["--gate", "G9"], "spec/non-merge", {
      GITHUB_ACTIONS: "true",
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: nmEvent,
      GITHUB_SHA: nmHead,
    }).output,
    /tested merge is not the recorded base\/head integration/u,
  );

  // Ticket missing / bad Kind in G9
  const badTicket = fixture(t, "ticket/demo-99");
  badTicket.commit();
  assert.match(runDeno(badTicket, ["--gate", "G9"], "ticket/demo-99").output, /expected exactly one .*issues\/99-/u);

  // 3. Direct driver: G1 staged, G10 staged & minimal biome.json, G2 failing product deno check & tsrs/ts mismatch, replay mock failures
  const drvDir = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-extra-drv-")));
  t.after(() => rmSync(drvDir, { recursive: true, force: true }));
  const drv = join(drvDir, "driver.ts");
  const directUrl = pathToFileURL(join(denoRoot, "direct-gates.ts")).href;
  const replayUrl = pathToFileURL(join(denoRoot, "replay.ts")).href;

  const dgRepo = fixture(t, "spec/dg");
  dgRepo.write("src/bad.ts", "export const bad: number = 'oops';\n");
  dgRepo.write("test/bad.test.ts", "export {};\n");
  dgRepo.commit();
  const fakeArch = join(dgRepo.root, ".tools/archgate");
  writeFileSync(
    fakeArch,
    `#!${process.execPath}\nconsole.log(process.argv.includes("--version") ? "0.63.0" : "{}");\n`,
    { mode: 0o755 },
  );
  writeFakePnpm(
    dgRepo,
    `if (args[1] === "biome" && args.includes("--version")) { console.log("Version: 2.6.11"); process.exit(0); }
if (args[1] === "biome") { console.log(JSON.stringify({ diagnostics: [{ severity: "info" }, { severity: "info", category: "lint/complexity/useMaxParams" }] })); process.exit(0); }
if (args[1] === "tsrs" && args.includes("--version")) { console.log("Version 7.1.1-rc (tsrs 7.1.0-rc.4, microsoft/TypeScript@752806420946)"); process.exit(0); }
if (args[1] === "tsc" && args.includes("--version")) { console.log("Version 7.1.1-rc"); process.exit(0); }
if (args[1] === "tsrs") { process.exit(0); }
process.exit(1);`,
  );

  // Replay mock repo
  const repRepo = fixture(t, "ticket/demo-01");
  missingSymbol(repRepo);
  const repHead = repRepo.commit();
  const repBase = repRepo.git("rev-parse", "origin/main").trim();

  writeFileSync(
    drv,
    `import { directGate } from ${JSON.stringify(directUrl)};
import { replayBehavior } from ${JSON.stringify(replayUrl)};
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const catchMsg = async (fn: () => unknown) => {
  try { return { ok: true, value: await fn() }; } catch (e) { return { ok: false, error: e instanceof Error ? e.message : String(e) }; }
};
const env = Deno.env.toObject();
const root = ${JSON.stringify(dgRepo.root)};
const base = { root, baseSha: "0".repeat(40), headSha: "0".repeat(40), branch: "spec/dg", env, tools: {} };
const g1Staged = await catchMsg(() => directGate("G1", { ...base, scope: "staged" }));
const g1BadVer = await catchMsg(() => directGate("G1", { ...base, env: { ...env, ARCHGATE_BIN: ${JSON.stringify(join(dgRepo.root, ".tools/nonexistent"))} } }));
// G10 staged + empty biome.json fallback
const validBiome = {
  linter: {
    rules: {
      suspicious: { noExplicitAny: "error", noTsIgnore: "error", noImportCycles: "error" },
      complexity: {
        noExcessiveCognitiveComplexity: { level: "info", options: { maxAllowedComplexity: 15 } },
        noExcessiveLinesPerFunction: { level: "info", options: { maxLines: 100, skipBlankLines: false, skipIifes: false } },
        useMaxParams: { level: "info", options: { max: 5 } },
      },
    },
  },
};
const bp = JSON.parse(readFileSync(join(root, ".superman/ci/bootstrap.json"), "utf8"));
bp.quality = { advisories: { cognitiveComplexity: 15, functionLines: 100, parameters: 5 } };
writeFileSync(join(root, ".superman/ci/bootstrap.json"), JSON.stringify(bp));
writeFileSync(join(root, "biome.json"), JSON.stringify(validBiome));
const g10Staged = await catchMsg(() => directGate("G10", { ...base, scope: "staged" }));
writeFileSync(join(root, "biome.json"), "{}");
const g10Empty = await catchMsg(() => directGate("G10", base));
// G2 failing product deno check (src/bad.ts has TS error)
const g2BadProd = await catchMsg(() => directGate("G2", base));
// replayBehavior mock execute failures: pnpm bad version, missing report, hook failure, unhandled error
const repRoot = ${JSON.stringify(repRepo.root)};
const repBase = ${JSON.stringify(repBase)};
const repHead = ${JSON.stringify(repHead)};
const repBadPnpm = await catchMsg(() =>
  replayBehavior(repRoot, repBase, repHead, env, {}, {}, {
    execute: async () => ({ status: 0, stdout: "0.0.0\\n", stderr: "", signal: null }),
  }),
);
const repNoReport = await catchMsg(() =>
  replayBehavior(repRoot, repBase, repHead, env, {}, {}, {
    execute: async (cmd, args) => args[0] === "--version"
      ? { status: 0, stdout: "12.29.0\\n", stderr: "", signal: null }
      : { status: 1, stdout: "", stderr: "boom", signal: null },
  }),
);
const repBadStdout = await catchMsg(() =>
  replayBehavior(repRoot, repBase, repHead, env, {}, {}, {
    execute: async (_cmd, args) => {
      if (args[0] === "--version") return { status: 0, stdout: "12.29.0\\n", stderr: "", signal: null };
      const outIdx = args.indexOf("--outputFile");
      if (outIdx >= 0) writeFileSync(args[outIdx + 1], "{}");
      return { status: 1, stdout: "unexpected stdout\\n", stderr: "", signal: null };
    },
  }),
);
const repHookFail = await catchMsg(() =>
  replayBehavior(repRoot, repBase, repHead, env, {}, {}, {
    execute: async (_cmd, args, opts) => {
      if (args[0] === "--version") return { status: 0, stdout: "12.29.0\\n", stderr: "", signal: null };
      const outIdx = args.indexOf("--outputFile");
      const rPath = args[outIdx + 1];
      writeFileSync(rPath, "{}");
      writeFileSync(String(opts.env?.SUPERMAN_REPLAY_COMPLETION), JSON.stringify({ schema: 1, modules: 1, hookFailures: 1, unfinishedHooks: 0, unhandledErrors: 0, reason: "failed" }));
      return { status: 1, stdout: "JSON report written to " + rPath + "\\n", stderr: "", signal: null };
    },
  }),
);
const repUnhandled = await catchMsg(() =>
  replayBehavior(repRoot, repBase, repHead, env, {}, {}, {
    execute: async (_cmd, args, opts) => {
      if (args[0] === "--version") return { status: 0, stdout: "12.29.0\\n", stderr: "", signal: null };
      const outIdx = args.indexOf("--outputFile");
      const rPath = args[outIdx + 1];
      writeFileSync(rPath, "{}");
      writeFileSync(String(opts.env?.SUPERMAN_REPLAY_COMPLETION), JSON.stringify({ schema: 1, modules: 1, hookFailures: 0, unfinishedHooks: 0, unhandledErrors: 2, reason: "failed" }));
      return { status: 1, stdout: "JSON report written to " + rPath + "\\n", stderr: "", signal: null };
    },
  }),
);
const makeRepExec = (reportObj: Record<string, unknown>, compTests: unknown[] = [], suiteErrors = 0) => async (_cmd: string, args: string[], opts: { cwd: string; env?: Record<string, string> }) => {
  if (args[0] === "--version") return { status: 0, stdout: "12.29.0\\n", stderr: "", signal: null };
  const outIdx = args.indexOf("--outputFile");
  const rPath = args[outIdx + 1];
  const rep = structuredClone(reportObj);
  const testArg = args.find((a) => a.endsWith(".test.ts")) ?? "test/missing.test.ts";
  const realCwd = realpathSync(opts.cwd);
  if (Array.isArray(rep.testResults)) {
    for (const tr of rep.testResults as { name?: string }[]) {
      if (tr.name === "$TEST") tr.name = join(realCwd, testArg);
    }
  }
  const cTests = (compTests as { file?: string }[]).map((t) => t.file === "$TEST" ? { ...t, file: join(realCwd, testArg) } : t);
  writeFileSync(rPath, JSON.stringify(rep));
  writeFileSync(String(opts.env?.SUPERMAN_REPLAY_COMPLETION), JSON.stringify({ schema: 1, modules: 1, hookFailures: 0, unfinishedHooks: 0, unhandledErrors: 0, suiteErrors, reason: "failed", tests: cTests }));
  return { status: 1, stdout: "JSON report written to " + rPath + "\\n", stderr: "", signal: null };
};
const baseJson = {
  numTotalTestSuites: 1,
  numPassedTestSuites: 0,
  numFailedTestSuites: 1,
  numPendingTestSuites: 0,
  numTotalTests: 1,
  numPassedTests: 0,
  numFailedTests: 1,
  numPendingTests: 0,
  numTodoTests: 0,
  snapshot: {},
  startTime: 1,
  success: false,
  testResults: [],
};
const repBadResultsLen = await catchMsg(() => replayBehavior(repRoot, repBase, repHead, env, {}, {}, { execute: makeRepExec(baseJson) }));
const repSetupFail = await catchMsg(() =>
  replayBehavior(repRoot, repBase, repHead, env, {}, {}, {
    execute: makeRepExec({ ...baseJson, testResults: [{ name: "$TEST", status: "failed", message: "boom", assertionResults: [] }] }),
  }),
);
const repBadAssertId = await catchMsg(() =>
  replayBehavior(repRoot, repBase, repHead, env, {}, {}, {
    execute: makeRepExec({ ...baseJson, testResults: [{ name: "$TEST", status: "failed", message: "", assertionResults: [{ ancestorTitles: [], title: "t", fullName: "wrong", status: "failed", failureMessages: ["AssertionError: x"] }] }] }),
  }),
);
const repNonAssertFail = await catchMsg(() =>
  replayBehavior(repRoot, repBase, repHead, env, {}, {}, {
    execute: makeRepExec({ ...baseJson, testResults: [{ name: "$TEST", status: "failed", message: "", assertionResults: [{ ancestorTitles: [], title: "t", fullName: "t", status: "failed", failureMessages: ["ReferenceError: x"] }] }] }),
  }),
);
const repBadFileStatus = await catchMsg(() =>
  replayBehavior(repRoot, repBase, repHead, env, {}, {}, {
    execute: makeRepExec({ ...baseJson, testResults: [{ name: "$TEST", status: "passed", message: "", assertionResults: [{ ancestorTitles: [], title: "t", fullName: "t", status: "failed", failureMessages: ["AssertionError: x"] }] }] }),
  }),
);
const repDisagreeComp = await catchMsg(() =>
  replayBehavior(repRoot, repBase, repHead, env, {}, {}, {
    execute: makeRepExec({ ...baseJson, testResults: [{ name: "$TEST", status: "failed", message: "", assertionResults: [{ ancestorTitles: [], title: "t", fullName: "t", status: "failed", failureMessages: ["AssertionError: x"] }] }] }, []),
  }),
);
const repSuiteErr = await catchMsg(() =>
  replayBehavior(repRoot, repBase, repHead, env, {}, {}, {
    execute: makeRepExec(
      { ...baseJson, testResults: [{ name: "$TEST", status: "failed", message: "", assertionResults: [{ ancestorTitles: [], title: "t", fullName: "t", status: "failed", failureMessages: ["AssertionError: x"] }] }] },
      [{ file: "$TEST", fullName: "t", status: "failed" }],
      1,
    ),
  }),
);
// G2 with fake deno wrong version, bad version output, and failing graph check; G11 CI delegation (non-linux-x64) & unknown severity
const fakeDenoBadVer = join(root, ".tools/deno-bad-ver");
writeFileSync(fakeDenoBadVer, "#!" + ${JSON.stringify(process.execPath)} + "\\nconsole.log('deno 0.0.1');\\n", { mode: 0o755 });
const fakeDenoNoVer = join(root, ".tools/deno-no-ver");
writeFileSync(fakeDenoNoVer, "#!" + ${JSON.stringify(process.execPath)} + "\\nconsole.log('bogus');\\n", { mode: 0o755 });
const fakeDenoCheckFail = join(root, ".tools/deno-check-fail");
writeFileSync(fakeDenoCheckFail, "#!" + ${JSON.stringify(process.execPath)} + "\\nif (process.argv.includes('--version')) console.log('deno 2.9.9'); else { console.error('TS2322'); process.exit(1); }\\n", { mode: 0o755 });
const g2BadDenoVer = await catchMsg(() => directGate("G2", { ...base, env: { ...env, SUPERMAN_DENO_BIN: fakeDenoBadVer } }));
const g2NoDenoVer = await catchMsg(() => directGate("G2", { ...base, env: { ...env, SUPERMAN_DENO_BIN: fakeDenoNoVer } }));
const g2CheckFail = await catchMsg(() => directGate("G2", { ...base, env: { ...env, SUPERMAN_DENO_BIN: fakeDenoCheckFail } }));
const g11Ci = await catchMsg(() => directGate("G11", { ...base, stage: "ci", env: { ...env, TRIVY_BIN: join(root, ".tools/no-trivy") } }));
const fakeTrivyUnknown = join(root, ".tools/trivy-unk");
writeFileSync(fakeTrivyUnknown, "#!" + ${JSON.stringify(process.execPath)} + "\\nif (process.argv.includes('--version')) console.log('Version: 0.77.0'); else console.log(JSON.stringify({ CreatedAt: new Date().toISOString(), Results: [{ Secrets: [{}] }] }));\\n", { mode: 0o755 });
const g11UnkSev = await catchMsg(() => directGate("G11", { ...base, env: { ...env, TRIVY_BIN: fakeTrivyUnknown } }));
// G1 snapshot Error & ARCHGATE_BIN unset with bad version
const g1SnapErr = await catchMsg(() => directGate("G1", { ...base, snapshot: new Error("snap fail") }));
const fakeArchBad = join(root, ".tools/archgate-bad");
writeFileSync(fakeArchBad, "#!" + ${JSON.stringify(process.execPath)} + "\\nconsole.log('0.0.0');\\n", { mode: 0o755 });
const g1WrongVer = await catchMsg(() => directGate("G1", { ...base, env: { ...env, ARCHGATE_BIN: fakeArchBad } }));
console.log(JSON.stringify({ g1Staged, g1BadVer, g10Staged, g10Empty, g2BadProd, repBadPnpm, repNoReport, repBadStdout, repHookFail, repUnhandled, repBadResultsLen, repSetupFail, repBadAssertId, repNonAssertFail, repBadFileStatus, repDisagreeComp, repSuiteErr, g2BadDenoVer, g2NoDenoVer, g2CheckFail, g11Ci, g11UnkSev, g1SnapErr, g1WrongVer }));
`,
  );
  const res = runOwned(explicitDeno(), ["run", ...denoProfile(), drv], {
    cwd: dgRepo.root,
    env: {
      ...isolated,
      PATH: `${join(dgRepo.root, ".tools")}${delimiter}${isolated.PATH}`,
      ARCHGATE_BIN: fakeArch,
      SUPERMAN_DENO_BIN: explicitDeno(),
      ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
      ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
    },
    encoding: "utf8",
    shell: false,
    timeout: 90_000,
  });
  assert.equal(res.status, 0, `${res.stdout}${res.stderr}`);
  const out = JSON.parse(res.stdout.trim().split("\n").at(-1) ?? "") as Record<
    string,
    { ok: boolean; value?: { status?: string; scope?: string }; error?: string }
  >;
  assert.equal(out.g1Staged.value?.scope, "staged");
  assert.equal(out.g1BadVer.ok, false);
  assert.equal(out.g10Staged.value?.scope, "staged");
  assert.match(out.g10Empty.error ?? "", /noExplicitAny must be an error/u);
  assert.match(out.g2BadProd.error ?? "", /G2: deno check failed/u);
  assert.match(out.repBadPnpm.error ?? "", /G9: pnpm pin expected/u);
  assert.match(out.repNoReport.error ?? "", /tool failure or missing report/u);
  assert.match(out.repBadStdout.error ?? "", /unhandled error or unknown tool output/u);
  assert.match(out.repHookFail.error ?? "", /fixture\/hook failure/u);
  assert.match(out.repUnhandled.error ?? "", /unhandled error or incomplete execution/u);
  assert.match(out.repBadResultsLen.error ?? "", /invalid report or incomplete test files/u);
  assert.match(out.repSetupFail.error ?? "", /setup\/import failure or unknown test file/u);
  assert.match(out.repBadAssertId.error ?? "", /unknown report test identity/u);
  assert.match(out.repNonAssertFail.error ?? "", /not a completed behavior assertion/u);
  assert.match(out.repBadFileStatus.error ?? "", /inconsistent report file status/u);
  assert.match(out.repDisagreeComp.error ?? "", /test identities disagree with completion evidence/u);
  assert.match(out.repSuiteErr.error ?? "", /fixture\/setup or import failure/u);
  assert.match(out.g2BadDenoVer.error ?? "", /Deno pin expected/u);
  assert.match(out.g2NoDenoVer.error ?? "", /did not report a version/u);
  assert.match(out.g2CheckFail.error ?? "", /G2: deno check failed/u);
  if (process.platform !== "linux" || process.arch !== "x64") {
    assert.equal(out.g11Ci.value?.status, "n/a");
  }
  assert.match(out.g11UnkSev.error ?? "", /UNKNOWN/u);
  assert.match(out.g1SnapErr.error ?? "", /snap fail/u);
  assert.match(out.g1WrongVer.error ?? "", /archgate executable version mismatch: 0\.0\.0/u);
});

test("Deno direct-gates delegates active G7 skill verification to reviewed ticket-08 verifier and binds inputs", async (t) => {
  const g7Repo = fixture(t, "spec/skills-pin");
  const pocockSha = "59db609eb1e18aaf59b63284d0e52255aff0c63c";
  const tddDigest = `sha256-${createHash("sha256").update("# tdd\n").digest("hex")}`;
  const shipBody = "---\nname: ship\ndisable-model-invocation: true\n---\n# ship\n";
  const shipDigest = `sha256-${createHash("sha256").update(shipBody).digest("hex")}`;
  const validConfig = {
    $schema: "file:./schema/config.v1.json",
    version: 1,
    forge: {
      kind: "github",
      repo: "r3dlex/superman",
      baseBranch: "main",
      requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "bootstrap (macos-15)", app: "github-actions" }],
    },
    identity: {
      approvers: ["br4vesirrobin"],
      agent: {
        mode: "app",
        app: {
          appId: 5526100,
          slug: "r3dlex-superman-bot",
          botLogin: "r3dlex-superman-bot[bot]",
          installationOwner: "r3dlex",
          repos: ["r3dlex/superman"],
        },
      },
    },
    paths: {
      whyAdrs: "docs/adr",
      glossary: "GLOSSARY.md",
      rules: ".archgate/adrs",
      tests: ["test/**/*.test.ts"],
      testSupport: ["test/**"],
      protected: ["superman.lock.json", "superman.*.json", ".claude/settings.json", ".claude-plugin/**"],
      protectedFields: [],
    },
    gates: {
      typecheck: ["pnpm", "exec", "tsrs", "--noEmit"],
      lint: ["pnpm", "exec", "biome", "ci"],
      test: ["pnpm", "exec", "vitest", "run"],
    },
    skills: {
      pocock: ["tdd"],
      overlay: ["ship"],
      delivery: "plugin",
      catalog: { repo: "r3dlex/superman", pocockSha },
      onDrift: "warn",
    },
  };
  const validLock = {
    version: 1,
    pocock: { repo: "mattpocock/skills", sha: pocockSha, files: { "skills/engineering/tdd/SKILL.md": tddDigest } },
    overlay: { repo: "r3dlex/superman", version: "0.1.0", files: { "skills/ship/SKILL.md": shipDigest } },
    tools: { deno: "2.9.8", node: "26", pnpm: "12.29.0" },
  };
  const validMarketplace = {
    name: "superman",
    owner: { name: "r3dlex" },
    description: "Pinned flow skills",
    plugins: [
      {
        name: "pocock",
        source: { source: "git-subdir", url: "mattpocock/skills", path: "skills", sha: pocockSha },
        strict: false,
        skills: ["./engineering/tdd"],
      },
    ],
  };
  const validSettings = {
    extraKnownMarketplaces: { superman: { source: { source: "github", repo: "r3dlex/superman" } } },
    enabledPlugins: { "pocock@superman": true, "superman@superman": true },
  };
  const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
  const firstResult = (run: ReturnType<typeof runDeno>) =>
    (run.receipt?.results as { status?: string; kind?: string; verifier?: string }[] | undefined)?.[0];

  const realMainUrl = pathToFileURL(join(repository, "src/main.ts")).href;
  // Base main already carries the ticket-08 verifier and canonical overlay skills.
  g7Repo.write("skills/ship/SKILL.md", shipBody);
  g7Repo.write("src/main.ts", `import ${JSON.stringify(realMainUrl)};\n`);
  g7Repo.commit();
  g7Repo.git("update-ref", "refs/remotes/origin/main", "HEAD");

  g7Repo.write("superman.config.json", json(validConfig));
  g7Repo.write("superman.lock.json", json(validLock));
  g7Repo.write(".claude-plugin/marketplace.json", json(validMarketplace));
  g7Repo.write(".claude/settings.json", json(validSettings));
  g7Repo.commit();

  // Active lock/catalog with matching ticket-08 verifier passes and records Deno pin.
  const passRun = runDeno(g7Repo, ["--gate", "G7"], "spec/skills-pin");
  assert.equal(passRun.status, 0, passRun.output);
  assert.equal(firstResult(passRun)?.status, "pass");
  assert.equal(firstResult(passRun)?.verifier, "src/main.ts skills verify --ci");
  assert.equal((passRun.receipt?.tools as { deno?: { status?: string } } | undefined)?.deno?.status, "pass");

  // Tampering a canonical overlay hash in superman.lock.json fails closed via the ticket-08 verifier.
  const badLock = {
    ...validLock,
    overlay: { ...validLock.overlay, files: { "skills/ship/SKILL.md": `sha256-${"0".repeat(64)}` } },
  };
  g7Repo.write("superman.lock.json", json(badLock));
  g7Repo.commit();
  const tamperRun = runDeno(g7Repo, ["--gate", "G7"], "spec/skills-pin");
  assert.equal(tamperRun.status, 1, tamperRun.output);
  assert.equal(firstResult(tamperRun)?.status, "fail");
  assert.equal(firstResult(tamperRun)?.kind, "failed-command");
  assert.match(tamperRun.output, /canonical overlay file differs from lock: skills\/ship\/SKILL\.md/u);

  // Restore committed bytes, then leave an uncommitted edit in superman.lock.json or skills/: local G7 refuses dirty input.
  g7Repo.write("superman.lock.json", json(validLock));
  g7Repo.commit();
  g7Repo.write("superman.lock.json", json({ ...validLock, tools: {} }));
  const dirtyRun = runDeno(g7Repo, ["--gate", "G7"], "spec/skills-pin");
  assert.equal(dirtyRun.status, 1, dirtyRun.output);
  assert.match(dirtyRun.output, /dirty inputs.*superman\.lock\.json/u);

  g7Repo.write("superman.lock.json", json(validLock));
  g7Repo.write("skills/ship/SKILL.md", `${shipBody}dirty\n`);
  const dirtySkillRun = runDeno(g7Repo, ["--gate", "G7"], "spec/skills-pin");
  assert.equal(dirtySkillRun.status, 1, dirtySkillRun.output);
  assert.match(dirtySkillRun.output, /dirty inputs.*skills\/ship\/SKILL\.md/u);

  // Restore clean bytes and stub verifier on base that exits 0 without the confirmation line: rejected as incomplete-report.
  g7Repo.write("skills/ship/SKILL.md", shipBody);
  g7Repo.write("src/main.ts", 'console.log("unexpected ok");\n');
  g7Repo.commit();
  g7Repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const badOutRun = runDeno(g7Repo, ["--gate", "G7"], "spec/skills-pin");
  assert.equal(badOutRun.status, 1, badOutRun.output);
  assert.equal(firstResult(badOutRun)?.status, "fail");
  assert.equal(firstResult(badOutRun)?.kind, "incomplete-report");
  assert.match(badOutRun.output, /G7: ticket-08 verifier produced unexpected output: unexpected ok/u);

  // Stub verifier with empty output hits the "(empty)" diagnostic branch.
  g7Repo.write("src/main.ts", "export {};\n");
  g7Repo.commit();
  g7Repo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const emptyOutRun = runDeno(g7Repo, ["--gate", "G7"], "spec/skills-pin");
  assert.equal(emptyOutRun.status, 1, emptyOutRun.output);
  assert.match(emptyOutRun.output, /G7: ticket-08 verifier produced unexpected output: \(empty\)/u);

  // Wrong Deno version during G7 attributes the error to G7 (not G2).
  const badDeno = join(g7Repo.root, ".tools/deno-bogus-g7");
  writeFileSync(badDeno, `#!${process.execPath}\nconsole.log("bogus");\n`, { mode: 0o755 });
  const badDenoRun = runDeno(g7Repo, ["--gate", "G7"], "spec/skills-pin", { SUPERMAN_DENO_BIN: badDeno });
  assert.equal(badDenoRun.status, 1, badDenoRun.output);
  assert.match(badDenoRun.output, /G7: the Deno runtime did not report a version/u);

  // Active lock with src/main.ts present but superman.config.json absent still fails closed with policy-refusal.
  const noCfgRepo = fixture(t, "spec/no-cfg");
  noCfgRepo.write("src/main.ts", "export {};\n");
  noCfgRepo.commit();
  noCfgRepo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  noCfgRepo.write("superman.lock.json", "{}\n");
  noCfgRepo.commit();
  const noCfgRun = runDeno(noCfgRepo, ["--gate", "G7"], "spec/no-cfg");
  assert.equal(noCfgRun.status, 1, noCfgRun.output);
  assert.match(noCfgRun.output, /active skill lock\/catalog needs the reviewed ticket-08 verifier/u);
});
