import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { extname, join, posix, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseTsSource } from "../../affected/tsParser.ts";
import { isTsJsFile, matchesAnchored } from "../../affected/tsResolve.ts";
import { loadConfigOrFail } from "../../config.ts";
import { pendingConfigPairTemp } from "../../configPair.ts";
import { sha256Hex } from "../../core/hash.ts";
import { type ExecHost, execText, hostRuntimeIdentity, sanitizeChildToolEnv } from "../../exec.ts";
import { runTool } from "../../runTool.ts";
import { type Environment, toolEnvironment, withLeftOut } from "../../toolEnv.ts";
import {
  type CoverageInventoryPolicy,
  type CoverageMetricTotals,
  checkSourceDirectives,
  evaluateCoverageReport,
  isStringArray,
  isValidMetricCounts,
  METRICS,
  parseCoverageInventoryPolicy,
  SOURCE_EXT,
} from "../coverage.ts";
import { CONVERSION_HOST, PRODUCT_TEST_HOST } from "./hosts.ts";

export const COVERAGE_MODES = ["full", "incremental", "nightly"] as const;

const POLICY_KEYS = ["version", "target", "minimum", "node", "product", "deno", "exclude", "tests", "testConcurrency"];
const REQUIRED_KEYS = ["version", "target", "minimum"];
const DENO_KEYS = ["root", "patterns", "members", "collector", "receipt"];

const LASTING_EXCLUSIONS = [
  "**/*.d.ts",
  "**/*.test.ts",
  "test/**",
  ".superman/ci/raw-fixture.ts",
  "vitest.config.ts",
  "vitest.config.stryker.ts",
];

const RETIRING_EXCLUSIONS = [
  ".scratch/superman-v0/deno-checker.manifest.ts",
  ".scratch/superman-v0/deno-coverage-independent.ts",
  ".scratch/superman-v0/deno-coverage-measurement.ts",
  ".scratch/superman-v0/gate1-loop-check.mjs",
  ".superman/ci/critical/fixture-context.ts",
  ".superman/deno-bootstrap/critical/bridge.ts",
  ".superman/deno-bootstrap/critical/vitest.config.mjs",
];

const REVIEWED_COLLECTORS = ["src/gates/coverage/collector.ts", ".superman/deno-bootstrap/coverage.ts"];
const REVIEWED_HOOK = ".superman/hooks/pre-commit";
const REVIEWED_HOOK_SHA256 = "63a83ecbcc208805badce3ca5840f03337da59f7bd9f364df050f7ec8dfbdea3";
const REVIEWED_EXTENSIONLESS = [".gitignore", ".npmrc", "CODEOWNERS", "LICENSE", "NOTICE"];
const IMPORT_SUFFIXES = ["", ".ts", ".tsx", ".js", ".mjs", ".cjs"];

const MEASUREMENT_ENVIRONMENT = {
  DENO_COVERAGE_DIR: undefined,
  DENO_DIR: undefined,
  NODE_TEST_CONTEXT: undefined,
  NODE_V8_COVERAGE: undefined,
};
const CHILD_TIMEOUT_MS = 1_200_000;
const CHILD_MAX_BYTES = 33_554_432;
const PINNED_PACKAGES = [
  ["c8", "c8"],
  ["vitest", "vitest"],
  ["@vitest/coverage-v8", "coverageV8"],
] as const;

type InventoryName = "node" | "product" | "deno";

type DenoScope = { root: string; members: string[] };

type CollectorPolicy = CoverageInventoryPolicy & {
  deno?: DenoScope;
  tests: string[];
  testConcurrency: number;
};

type CoverageScope = { inventories: Partial<Record<InventoryName, string[]>>; excluded: string[] };

type InventoryTotals = { name: InventoryName; total: CoverageMetricTotals };

type MeasuredInventory = InventoryTotals & { reportedFiles: string[] };

type CollectCoverageOptions = {
  cwd: string;
  mode: (typeof COVERAGE_MODES)[number];
  host?: ExecHost;
  env?: Environment;
};

type CollectCoverageResult = { code: 0 | 1 | 2; stdout: string; stderr: string; receipt?: string };

type Session = {
  root: string;
  env: Environment;
  declared?: readonly string[];
  host?: ExecHost;
  stdout: string[];
  stderr: string[];
};

type InputSnapshot = { revision: string; files: string[]; hash: string };

type Bootstrap = { tools: Record<string, string>; productTests: string[] };

type Suites = Record<InventoryName, string[]>;

type Stage = { argv: string[]; env?: Environment; input?: string; runsTests?: boolean };

type Measurement = {
  mode: CollectCoverageOptions["mode"];
  runtime?: string;
  fallbackReason: string | null;
  versions: Record<string, string>;
  policy: CollectorPolicy;
  inputs: InputSnapshot;
  scope: CoverageScope;
  suites: Suites;
  directory: string;
};

class CoverageRefusal extends Error {}

function readJson(...segments: string[]): unknown {
  return JSON.parse(readFileSync(join(...segments), "utf8"));
}

function sameEntries(left: readonly string[], right: readonly string[]): boolean {
  return JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());
}

function refuseUnsupportedKeys(subject: string, declared: object, supported: readonly string[]): void {
  const unsupported = Object.keys(declared).filter((key) => !supported.includes(key));
  if (unsupported.length > 0) throw new Error(`${subject} has unsupported keys: ${unsupported.join(", ")}`);
}

export function parseCollectorPolicy(raw: unknown): CollectorPolicy {
  const parsed = parseCoverageInventoryPolicy(raw);
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  const { policy } = parsed;
  const document = raw as Record<string, unknown>;
  refuseUnsupportedKeys("Coverage policy", document, POLICY_KEYS);
  const absent = REQUIRED_KEYS.filter((key) => !Object.hasOwn(document, key));
  if (absent.length > 0) throw new Error(`Coverage policy does not declare: ${absent.join(", ")}`);
  const reviewed = [LASTING_EXCLUSIONS, [...LASTING_EXCLUSIONS, ...RETIRING_EXCLUSIONS]];
  if (!reviewed.some((entries) => sameEntries(entries, policy.exclude))) {
    throw new Error("Coverage exclusions require reviewed test-only modeling");
  }
  const { tests = [], testConcurrency = 1 } = document;
  if (!isStringArray(tests, true)) throw new Error("Coverage policy tests must be an array of non-empty strings");
  if (!Number.isSafeInteger(testConcurrency) || (testConcurrency as number) < 1) {
    throw new Error("Coverage policy testConcurrency must be a positive integer");
  }
  const deno = document.deno as (DenoScope & { collector: string }) | undefined;
  if (deno) {
    refuseUnsupportedKeys("Coverage deno inventory", deno, DENO_KEYS);
    if (!REVIEWED_COLLECTORS.includes(deno.collector)) {
      throw new Error(`Coverage deno collector is not a reviewed collector: ${JSON.stringify(deno.collector)}`);
    }
  }
  return {
    ...policy,
    ...(deno ? { deno: { root: deno.root, members: deno.members } } : {}),
    tests,
    testConcurrency: testConcurrency as number,
  };
}

function refuseRuntimeCode(root: string, file: string): void {
  const path = join(root, file);
  const stat = lstatSync(path);
  if (!stat.isFile()) return;
  const content = readFileSync(path, "utf8");
  if (file === REVIEWED_HOOK && sha256Hex(content) === REVIEWED_HOOK_SHA256) return;
  const executable = (stat.mode & 0o111) !== 0 || content.startsWith("#!");
  if (executable || (!extname(file) && !REVIEWED_EXTENSIONLESS.includes(file))) {
    throw new Error(`Coverage scope does not model repository runtime code: ${file}`);
  }
}

function refuseReachable(file: string): never {
  throw new Error(`Coverage scope does not model runtime-reachable excluded module: ${file}`);
}

function refuseStartedTests(content: string, excluded: ReadonlySet<string>): void {
  const starts = /\b(?:execFileSync|spawnSync|execFile|spawn)\s*\([^;\n]*["']([^"']*\.test\.ts)["']/gu;
  for (const [, started] of content.matchAll(starts)) {
    const file = posix.normalize(started as string);
    if (excluded.has(file)) refuseReachable(file);
  }
}

function refuseReachedExclusions(file: string, content: string, excluded: ReadonlySet<string>): void {
  const { specifiers, issues } = parseTsSource(content);
  if (issues.some((issue) => issue.kind === "syntax-error")) {
    throw new Error(`Coverage cannot read the imports of ${file}`);
  }
  for (const { specifier, kind } of specifiers) {
    if (kind === "type" || !specifier.startsWith(".")) continue;
    const base = posix.join(posix.dirname(file), specifier);
    const reached = IMPORT_SUFFIXES.map((suffix) => `${base}${suffix}`).find((path) => excluded.has(path));
    if (reached) refuseReachable(reached);
  }
}

function checkInventoriedSource(root: string, file: string, excluded: ReadonlySet<string>): void {
  if (!lstatSync(join(root, file)).isFile()) throw new Error(`Coverage source must be a regular file: ${file}`);
  const content = readFileSync(join(root, file), "utf8");
  const errors: string[] = [];
  checkSourceDirectives(file, content, errors);
  if (errors.length > 0) throw new Error(errors.join("; "));
  refuseReachedExclusions(file, content, excluded);
}

function checkDenoMembers({ root, members }: DenoScope, inventories: CoverageScope["inventories"]): void {
  const { deno = [], ...others } = inventories;
  const absent = members.find((member) => !deno.includes(member));
  if (absent) throw new Error(`Coverage deno inventory does not resolve its declared member: ${absent}`);
  const claimed = Object.values(others).flat();
  const candidates = [...deno, ...claimed.filter((file) => file.startsWith(`${root}/`))];
  const undeclared = candidates.find((file) => !members.includes(file));
  if (undeclared) throw new Error(`Coverage deno inventory does not declare the source file: ${undeclared}`);
}

export function resolveCoverageScope(root: string, policy: CollectorPolicy, files: readonly string[]): CoverageScope {
  const patterns = Object.entries(policy.inventories) as [InventoryName, string[]][];
  const inventories: CoverageScope["inventories"] = Object.fromEntries(patterns.map(([name]) => [name, []]));
  const excluded: string[] = [];
  for (const file of files) {
    if (matchesAnchored(policy.exclude, file)) {
      excluded.push(file);
      continue;
    }
    const owner = patterns.find(([, globs]) => matchesAnchored(globs, file));
    if (owner) {
      (inventories[owner[0]] as string[]).push(file);
      continue;
    }
    if (SOURCE_EXT.test(file)) throw new Error(`Coverage scope does not model source file: ${file}`);
    refuseRuntimeCode(root, file);
  }
  if (policy.deno) checkDenoMembers(policy.deno, inventories);
  const unreachable = new Set(excluded);
  for (const file of Object.values(inventories).flat()) checkInventoriedSource(root, file, unreachable);
  for (const file of files) {
    if (isTsJsFile(file) && lstatSync(join(root, file)).isFile()) {
      refuseStartedTests(readFileSync(join(root, file), "utf8"), unreachable);
    }
  }
  return { inventories, excluded };
}

export function coverageShortfalls(
  policy: Pick<CollectorPolicy, "minimum">,
  measured: readonly InventoryTotals[],
): string[] {
  const shortfalls: string[] = [];
  for (const { name, total } of measured) {
    for (const metric of METRICS) {
      const counts = total[metric];
      if (!isValidMetricCounts(counts)) continue;
      if (counts.covered * 100 < policy.minimum[metric] * counts.total) {
        shortfalls.push(`${metric} ${counts.pct}% (${name})`);
      }
    }
  }
  return shortfalls;
}

function readGit(session: Session, ...args: string[]): Promise<string> {
  const env = { ...sanitizeChildToolEnv(session.env), ...MEASUREMENT_ENVIRONMENT, NODE_OPTIONS: undefined };
  return execText(["git", ...args], { cwd: session.root, env, maxBytes: CHILD_MAX_BYTES }, session.host);
}

function readNodeVersion({ root, env, host }: Session): Promise<string> {
  const probe = { cwd: root, env: toolEnvironment(root, env, { sanitized: true }), maxBytes: CHILD_MAX_BYTES };
  return execText(["node", "--version"], probe, host);
}

async function snapshotInputs(session: Session): Promise<InputSnapshot> {
  const revision = (await readGit(session, "rev-parse", "--verify", "HEAD^{commit}")).trim();
  const listed = await readGit(session, "ls-files", "-z", "--cached", "--others", "--exclude-standard");
  const files = listed.split("\0").filter(Boolean);
  const entries = files.map((file) => {
    const path = join(session.root, file);
    const stat = lstatSync(path);
    return [file, stat.mode, sha256Hex(stat.isSymbolicLink() ? readlinkSync(path) : readFileSync(path))];
  });
  return { revision, files, hash: sha256Hex(revision + JSON.stringify(entries)) };
}

async function checkToolPins(session: Session, tools: Bootstrap["tools"]): Promise<Record<string, string>> {
  const reported = await readNodeVersion(session);
  const node = [...reported.matchAll(/^v(\d+\.\d+\.\d+)$/gmu)].at(-1)?.[1];
  if (!node || ![node, node.split(".")[0]].includes(tools.node)) throw new Error("Coverage node pin mismatch");
  const { devDependencies } = readJson(session.root, "package.json") as { devDependencies: Record<string, string> };
  const versions: Record<string, string> = { node: `v${node}` };
  for (const [name, pin] of PINNED_PACKAGES) {
    const { version } = readJson(session.root, "node_modules", name, "package.json") as { version: string };
    if (version !== tools[pin] || version !== devDependencies[name]) throw new Error(`Coverage ${name} pin mismatch`);
    versions[pin] = version;
  }
  return versions;
}

function selectSuites(policy: CollectorPolicy, scope: CoverageScope, files: readonly string[], product: string[]) {
  const suites: Suites = {
    node: files.filter((file) => matchesAnchored(policy.tests, file)),
    product: files.filter((file) => matchesAnchored(product, file)),
    deno: files.filter((file) => file.startsWith(`${policy.deno?.root}/tests/`) && file.endsWith(".test.ts")),
  };
  for (const [name, tests] of Object.entries(suites) as [InventoryName, string[]][]) {
    const required = name === "node" || scope.inventories[name] !== undefined;
    if (required && tests.length === 0) throw new Error(`Coverage selects no ${name} tests`);
  }
  return suites;
}

function judgeScope(root: string, policy: CollectorPolicy, files: readonly string[], product: string[]) {
  try {
    const scope = resolveCoverageScope(root, policy, files);
    const empty = Object.entries(scope.inventories).filter(([, sources]) => sources.length === 0);
    if (empty.length > 0) {
      const names = empty.map(([name]) => name).join(", ");
      throw new Error(`Coverage finds no source file of the declared inventory: ${names}`);
    }
    return { scope, suites: selectSuites(policy, scope, files, product) };
  } catch (error) {
    throw new CoverageRefusal((error as Error).message);
  }
}

function refuseAlias(aliased: boolean): void {
  if (aliased) throw new Error("Coverage output cannot be an alias");
}

function createReportDirectory(root: string): string {
  const parent = join(root, ".superman-ci");
  mkdirSync(parent, { recursive: true });
  refuseAlias(realpathSync(parent) !== parent);
  return mkdtempSync(join(parent, "coverage-deno-"));
}

function checkReportDirectory(directory: string): void {
  refuseAlias(realpathSync(directory) !== directory);
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) checkReportDirectory(path);
    else refuseAlias(!entry.isFile() || lstatSync(path).nlink !== 1);
  }
}

function readTotals(directory: string): CoverageMetricTotals {
  const { total = {} } = readJson(directory, "coverage-summary.json") as { total?: Partial<CoverageMetricTotals> };
  return total as CoverageMetricTotals;
}

function aggregateErrors(total: CoverageMetricTotals): string[] {
  const broken = METRICS.filter((metric) => !isValidMetricCounts(total[metric]) || total[metric].skipped !== 0);
  return broken.map((metric) => `coverage (aggregate): invalid or skipped ${metric} counts`);
}

async function runStage(session: Session, label: string, stage: Stage): Promise<void> {
  const { root, host, env, declared } = session;
  const set = { ...MEASUREMENT_ENVIRONMENT, ...stage.env };
  const options = { host, env, declared, repositoryCommand: true, sanitized: true, set, input: stage.input };
  const result = await runTool(root, stage.argv, options, CHILD_TIMEOUT_MS, CHILD_MAX_BYTES);
  session.stdout.push(result.stdout);
  session.stderr.push(result.stderr);
  if (result.status === 0 && !result.error) return;
  const code = result.error?.code ?? null;
  const ending = `${label} failed (status=${result.status}, signal=${result.signal}, error.code=${code})`;
  const failure = withLeftOut(ending, result);
  const testFailed = stage.runsTests && result.status === 1 && !result.error;
  throw testFailed ? new CoverageRefusal(failure) : new Error(failure);
}

async function runSuites(session: Session, measurement: Measurement, work: string): Promise<void> {
  const { runtime, policy, inputs, scope, suites, directory } = measurement;
  const absolute = (files: string[]) => files.map((file) => join(session.root, file));
  const { node, product, deno = [] } = scope.inventories;
  const run = async (label: string, stage: Stage) => {
    await runStage(session, label, stage);
    const { hash } = await snapshotInputs(session);
    if (hash !== inputs.hash) throw new Error("Coverage inputs changed; caller changes were preserved");
    checkReportDirectory(directory);
  };
  const suite = (files: string[]) => [
    "node",
    "--test",
    `--test-concurrency=${policy.testConcurrency}`,
    "--test-reporter=tap",
    ...files,
  ];
  const program = (source: string) => ["node", "--input-type=module", "--eval", source];
  const path = {
    emitted: join(work, "deno"),
    denoRaw: join(work, "deno-v8"),
    nodeRaw: join(work, "node-v8"),
    vitest: join(work, "product"),
    vitestReport: join(work, "product.json"),
  };
  for (const raw of [path.denoRaw, path.nodeRaw]) mkdirSync(raw);
  if (runtime) {
    const env = { DENO_DIR: path.emitted, DENO_NO_UPDATE_CHECK: "1", DENO_NO_PACKAGE_JSON: "1" };
    const emit = [runtime, "cache", "--no-config", "--no-lock", "--no-npm", "--no-remote", ...absolute(deno)];
    await run("Coverage deno emit", { argv: emit, env });
    await run("Coverage deno process tests", {
      argv: suite(suites.deno),
      env: { ...env, DENO_COVERAGE_DIR: path.denoRaw },
      runsTests: true,
    });
  }
  await run("Coverage node process tests", {
    argv: suite(suites.node),
    env: { NODE_V8_COVERAGE: path.nodeRaw },
    runsTests: true,
  });
  if (product) {
    const input = { tests: suites.product, include: product, reportsDirectory: path.vitest, output: path.vitestReport };
    await run("Coverage product tests", {
      argv: program(PRODUCT_TEST_HOST),
      input: JSON.stringify(input),
      runsTests: true,
    });
  }
  const conversion = {
    root: session.root,
    output: directory,
    tracked: inputs.files,
    allowed: [...Object.values(scope.inventories).flat(), ...scope.excluded],
    deno: runtime ? { raw: path.denoRaw, emitted: path.emitted, files: absolute(deno) } : null,
    node: node ? { raw: path.nodeRaw, files: absolute(node) } : null,
    product: product ? { report: path.vitestReport, files: absolute(product) } : null,
  };
  await run("Coverage conversion", { argv: program(CONVERSION_HOST), input: JSON.stringify(conversion) });
}

function denoExecutable(host?: ExecHost): string {
  const { execPath, standalone } = hostRuntimeIdentity(host);
  if (standalone || !execPath) throw new Error("Coverage cannot measure a deno inventory without a deno executable");
  return execPath;
}

function readBootstrap(root: string): Bootstrap {
  const file = ".superman/ci/bootstrap.json";
  const { tools, test } = readJson(root, file) as { tools: Bootstrap["tools"]; test?: { files?: unknown } };
  if (typeof tools !== "object" || tools === null) throw new Error(`tools in ${file} must be an object`);
  const productTests = test?.files;
  if (!isStringArray(productTests, true)) {
    throw new Error(`test.files in ${file} must be an array of non-empty strings`);
  }
  return { tools, productTests };
}

async function planMeasurement(session: Session, mode: CollectCoverageOptions["mode"]): Promise<Measurement> {
  const fallbackReason =
    mode === "incremental" ? "incremental coverage reuse is not activated; no trusted complete coverage ledger" : null;
  const suffix = fallbackReason ? ` (${fallbackReason})` : "";
  session.stdout.push(`Coverage execution: ${mode} request; uncached full${suffix}\n`);
  const policy = parseCollectorPolicy(readJson(session.root, ".superman/ci/coverage.json"));
  const runtime = policy.deno && denoExecutable(session.host);
  const { tools, productTests } = readBootstrap(session.root);
  const versions = await checkToolPins(session, tools);
  const inputs = await snapshotInputs(session);
  const { scope, suites } = judgeScope(session.root, policy, inputs.files, productTests);
  const directory = createReportDirectory(session.root);
  return { mode, runtime, fallbackReason, versions, policy, inputs, scope, suites, directory };
}

function readInventories(session: Session, { scope, directory }: Measurement): MeasuredInventory[] {
  const names = (["deno", "product", "node"] as const).filter((name) => scope.inventories[name]);
  return names.map((name) => {
    const report = join(directory, name);
    const files = Object.keys(readJson(report, "coverage-final.json") as object);
    return { name, total: readTotals(report), reportedFiles: files.map((file) => relative(session.root, file)) };
  });
}

function checkReports(
  { mode, policy, scope, directory }: Measurement,
  measured: readonly MeasuredInventory[],
  total: CoverageMetricTotals,
): void {
  const { errors } = evaluateCoverageReport({
    policy,
    mode,
    outputDir: directory,
    reusedFiles: 0,
    inventories: measured.map(({ name, total: totals, reportedFiles }) => ({
      name,
      expectedFiles: scope.inventories[name] as string[],
      reportedFiles,
      totals,
    })),
  });
  const refusals = [...errors, ...aggregateErrors(total)];
  if (refusals.length > 0) throw new Error(`Coverage report refused: ${refusals.join("; ")}`);
}

function describeMeasurement(session: Session, measurement: Measurement, measured: readonly MeasuredInventory[]) {
  const { fallbackReason, versions, policy, inputs, scope } = measurement;
  const inventories = measured.map(({ name, total, reportedFiles }) => [name, { files: reportedFiles.length, total }]);
  const collector = realpathSync(fileURLToPath(import.meta.url));
  return {
    schema: "superman.coverage/1",
    mergeAuthority: "none",
    requestedMode: measurement.mode,
    execution: "full",
    cachedFiles: 0,
    fallbackReason,
    evaluatedSha: inputs.revision,
    platform: `${process.platform}-${process.arch}`,
    minimum: policy.minimum,
    target: policy.target,
    testConcurrency: policy.testConcurrency,
    inputsHash: inputs.hash,
    sources: Object.values(scope.inventories).flat().sort(),
    collector: { file: relative(session.root, collector), sha256: sha256Hex(readFileSync(collector)) },
    tools: {
      node: versions.node,
      deno: hostRuntimeIdentity(session.host).denoVersion,
      c8: versions.c8,
      vitest: versions.vitest,
      coverageV8: versions.coverageV8,
      conversion: "ast-v8-to-istanbul (locked, Node conversion host)",
    },
    inventories: Object.fromEntries(inventories),
    candidateMeasurement: null,
    denoMeasurement: null,
  };
}

async function measureCoverage(session: Session, mode: CollectCoverageOptions["mode"]) {
  const measurement = await planMeasurement(session, mode);
  const work = realpathSync(mkdtempSync(join(tmpdir(), "superman-coverage-")));
  try {
    await runSuites(session, measurement, work);
  } finally {
    rmSync(work, { recursive: true });
  }
  const { policy, directory } = measurement;
  session.stdout.push(`Coverage reports: ${directory}\n`);
  const measured = readInventories(session, measurement);
  const total = readTotals(directory);
  const shortfalls = coverageShortfalls(policy, measured);
  const passed = shortfalls.length === 0;
  if (passed) checkReports(measurement, measured, total);
  const receipt = join(directory, "coverage-receipt.json");
  const document = {
    ...describeMeasurement(session, measurement, measured),
    total,
    carriedObligations: [],
    verdict: passed ? "pass" : "fail",
  };
  writeFileSync(receipt, `${JSON.stringify(document, null, 2)}\n`);
  const outcome = passed
    ? `Coverage: pass (every inventory reaches its declared floors; target ${policy.target}%)`
    : `Coverage below the declared floor: ${shortfalls.join(", ")}`;
  session.stdout.push(`${outcome}\n`);
  return { receipt, passed };
}

export async function collectCoverage(options: CollectCoverageOptions): Promise<CollectCoverageResult> {
  const root = realpathSync(options.cwd);
  const loaded =
    pendingConfigPairTemp(root) || existsSync(join(root, "superman.config.json")) ? loadConfigOrFail(root) : undefined;
  if (loaded?.ok === false) return loaded.failure;
  const session: Session = {
    root,
    env: options.env ?? process.env,
    declared: loaded?.config.gates.env,
    host: options.host,
    stdout: [],
    stderr: [],
  };
  const report = (code: CollectCoverageResult["code"], receipt?: string): CollectCoverageResult => ({
    code,
    stdout: session.stdout.join(""),
    stderr: session.stderr.join(""),
    receipt,
  });
  try {
    const { receipt, passed } = await measureCoverage(session, options.mode);
    return report(passed ? 0 : 1, receipt);
  } catch (error) {
    session.stderr.push(`${(error as Error).message}\n`);
    return report(error instanceof CoverageRefusal ? 1 : 2);
  }
}
