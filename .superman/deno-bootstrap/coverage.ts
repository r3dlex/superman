#!/usr/bin/env deno
// Unified post-cutover coverage collector.
//
// Measures every declared coverage inventory under one fail-closed roof:
// - `deno`: operational Deno root via isolated `deno cache` SWC emit, native
//   Deno V8 profiles, byte-for-byte verified inline V3 source maps, and the
//   locked AST converter.
// - `product`: product `src/**/*.ts` inventory via the pinned Node/Vitest host.
// - `rules` / `node` (and optional `candidate` when present): Node-hosted
//   inventories via `NODE_V8_COVERAGE`, `stripTypeScriptTypes`, and the locked
//   AST converter.
//
// Every active inventory is hard-enforced >=90% across all four independent
// metrics (`lines`, `statements`, `branches`, `functions`) with zero carried
// obligations. All child processes go through the approved exec seam
// (`exec.ts` / `replay.ts`); no `node:child_process` is imported here.
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, matchesGlob, normalize, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "./exec.ts";
import { fixtureEnvironment } from "./fixture-env.ts";
import { nodeRuntimeVersion, runOwned } from "./replay.ts";

const METRICS = ["lines", "statements", "branches", "functions"] as const;
const VALID_MODES = ["full", "incremental", "nightly"] as const;
const VALID_ONLY = ["deno", "product", "rules", "node", "candidate"] as const;

type Mode = (typeof VALID_MODES)[number];
type InventoryName = (typeof VALID_ONLY)[number];
type MetricCount = { total: number; covered: number; skipped: number; pct: number };
type MetricTotals = Record<(typeof METRICS)[number], MetricCount>;
type InventoryReport = { files: number; total: MetricTotals } | { status: "n/a"; files: 0; total: null };

type DenoScope = {
  root: string;
  patterns: string[];
  members: string[];
  collector: string;
  tests?: string[];
};

type NodeHostedScope = {
  name: "rules" | "node";
  patterns: string[];
  tests: string[];
};

type CandidateSuite = {
  kind: "test" | "program";
  file: string;
  pattern?: string;
  environment?: Record<string, string>;
  arguments?: string[];
  fixtures?: string[];
};

type CandidateScope = {
  root: string;
  patterns: string[];
  members: string[];
  suites: CandidateSuite[];
};

type CandidateMeasurement = {
  suites: Array<{ file: string; kind: string; outcome: string; pattern?: string; selected?: number }>;
};

const REVIEWED_EXCLUSIONS = [
  "**/*.d.ts",
  "**/*.test.ts",
  "test/**",
  ".scratch/superman-v0/deno-checker.manifest.ts",
  ".scratch/superman-v0/deno-coverage-independent.ts",
  ".scratch/superman-v0/deno-coverage-measurement.ts",
  ".scratch/superman-v0/gate1-loop-check.mjs",
  ".superman/ci/raw-fixture.ts",
  ".superman/ci/critical/fixture-context.ts",
  ".superman/deno-bootstrap/critical/bridge.ts",
  ".superman/deno-bootstrap/critical/vitest.config.mjs",
  "vitest.config.ts",
  "vitest.config.stryker.ts",
];

// The portable Deno hook asset written by `superman init` is owned and
// coverage-measured as text in `src/templates/runtime.ts` (`hookTemplate()`).
// Only the exact reviewed bytes at this path are exempted; any edit fails closed.
const REVIEWED_HOOK_ASSET = ".superman/hooks/pre-commit";
const REVIEWED_HOOK_SHA256 = "63a83ecbcc208805badce3ca5840f03337da59f7bd9f364df050f7ec8dfbdea3";

/**
 * Bounded pinned Vitest host for the `product` inventory under `src/`.
 *
 * Runs with explicit `exclude: []` and `ignoreClassMethods: []`, writes the
 * raw Istanbul coverage map to a parent-owned temp file outside the checkout,
 * and never publishes reports directly into `.superman-ci/`.
 */
const VITEST_HOST = `
import { writeFileSync } from "node:fs";
import { createVitest } from "vitest/node";

const [tests, include, reportsDirectory, outputPath] = JSON.parse(process.argv[1]);
let coverage;
const context = await createVitest({
  config: "vitest.config.ts",
  include: tests,
  run: true,
  watch: false,
  cache: false,
  reporters: ["default", { onCoverage(result) { coverage = result.toJSON(); } }],
  passWithNoTests: false,
  coverage: {
    enabled: true,
    provider: "v8",
    include,
    exclude: [],
    ignoreClassMethods: [],
    reporter: [],
    reportsDirectory,
  },
});
try {
  await context.start(tests);
  if (!coverage) throw new Error("Missing Vitest coverage");
  writeFileSync(outputPath, JSON.stringify(coverage));
} finally {
  await context.close();
}
`;

/**
 * Bounded Node conversion and disjoint aggregation host.
 *
 * Converts Deno V8 profiles (against byte-for-byte verified SWC emits and
 * inline V3 source maps), converts Node V8 profiles (`rules`, `node`,
 * `candidate` via `stripTypeScriptTypes` + `ast-v8-to-istanbul`), verifies
 * exact `product` report membership, enforces disjointness across inventories,
 * and writes per-inventory plus unified aggregate Istanbul reports.
 */
const CONVERSION_HOST = `
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { isAbsolute, join, matchesGlob, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.resolve("c8"));
const coverage = require("istanbul-lib-coverage");
const reporting = require("istanbul-lib-report");
const reporters = require("istanbul-reports");
const v8 = require("@bcoe/v8-coverage");
const v8Require = createRequire(import.meta.resolve("@vitest/coverage-v8"));
const { convert } = await import(pathToFileURL(v8Require.resolve("ast-v8-to-istanbul")).href);
const { parseAstAsync } = await import(pathToFileURL(v8Require.resolve("vite")).href);

const payload = JSON.parse(process.argv[1]);
const { root, output, tracked, modeled, excludePatterns } = payload;
const trackedSet = new Set(tracked);
const modeledSet = new Set(modeled);
const excluded = (file) =>
  file.endsWith(".test.ts") ||
  file.endsWith(".d.ts") ||
  excludePatterns.some((entry) => matchesGlob(file, entry));

const checkObservedUrl = (url) => {
  if (typeof url !== "string") throw new Error("Coverage has invalid native V8 script identity");
  if (!url.startsWith("file:")) return;
  const path = fileURLToPath(url);
  const owned = relative(root, path);
  if (
    owned !== ".." &&
    !owned.startsWith(".." + sep) &&
    !isAbsolute(owned) &&
    !(owned.split(sep).includes("node_modules") && !trackedSet.has(owned)) &&
    !modeledSet.has(owned) &&
    !excluded(owned)
  )
    throw new Error("Coverage scope does not model repository runtime code: " + owned);
};

const B64_VLQ = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const decodeVlqSegment = (segment, file) => {
  if (!segment) throw new Error("Coverage executed source map has invalid mappings: " + file);
  const values = [];
  let index = 0;
  while (index < segment.length) {
    let result = 0;
    let shift = 0;
    let cont = true;
    while (cont) {
      if (index >= segment.length || shift > 30)
        throw new Error("Coverage executed source map has invalid mappings: " + file);
      const digit = B64_VLQ.indexOf(segment[index++]);
      if (digit < 0) throw new Error("Coverage executed source map has invalid mappings: " + file);
      cont = (digit & 32) !== 0;
      result += (digit & 31) << shift;
      shift += 5;
    }
    values.push((result & 1) === 1 ? -(result >> 1) : result >> 1);
  }
  return values;
};

const validateMappings = (sourceMap, runtimeCode, originalSource, file) => {
  const genLines = sourceMap.mappings.split(";");
  if (genLines.length > runtimeCode.split("\\n").length)
    throw new Error("Coverage executed source map maps outside executed transformation: " + file);
  const origLines = originalSource.split("\\n");
  let srcIdx = 0;
  let origLine = 0;
  let origCol = 0;
  let nameIdx = 0;
  for (const lineStr of genLines) {
    if (!lineStr) continue;
    let genCol = 0;
    for (const seg of lineStr.split(",")) {
      const values = decodeVlqSegment(seg, file);
      if (values.length !== 1 && values.length !== 4 && values.length !== 5)
        throw new Error("Coverage executed source map has invalid mappings: " + file);
      genCol += values[0];
      if (genCol < 0) throw new Error("Coverage executed source map maps outside executed transformation: " + file);
      if (values.length >= 4) {
        srcIdx += values[1];
        origLine += values[2];
        origCol += values[3];
        if (srcIdx !== 0)
          throw new Error("Coverage executed source map does not point at the original file: " + file);
        if (origLine < 0 || origLine >= origLines.length || origCol < 0 || origCol > origLines[origLine].length + 1)
          throw new Error("Coverage executed source map maps outside original source: " + file);
        if (values.length === 5) {
          nameIdx += values[4];
          if (nameIdx < 0 || nameIdx >= sourceMap.names.length)
            throw new Error("Coverage executed source map has invalid mappings: " + file);
        }
      }
    }
  }
};

const extractInlineMap = (code, file) => {
  const trimmed = code.trimEnd();
  const lineStart = trimmed.lastIndexOf("\\n") + 1;
  const lastLine = trimmed.slice(lineStart);
  const match = /^\\/\\/#\\s*sourceMappingURL=(.+)$/u.exec(lastLine);
  if (!match?.[1]) throw new Error("Coverage executed transformation has no inline source map: " + file);
  const dataUri = /^data:application\\/json(?:;charset=utf-8)?;base64,([A-Za-z0-9+/]+={0,2})$/iu.exec(match[1].trim());
  if (!dataUri?.[1]) throw new Error("Coverage executed source map is not base64 encoded: " + file);
  const payloadStr = dataUri[1];
  const decoded = Buffer.from(payloadStr, "base64");
  if (payloadStr.length % 4 !== 0 || decoded.toString("base64") !== payloadStr)
    throw new Error("Coverage executed source map is not base64 encoded: " + file);
  let parsed;
  try {
    parsed = JSON.parse(decoded.toString("utf8"));
  } catch {
    throw new Error("Coverage executed source map is malformed: " + file);
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    parsed.version !== 3 ||
    !Array.isArray(parsed.sources) ||
    !Array.isArray(parsed.names) ||
    !parsed.names.every((entry) => typeof entry === "string") ||
    typeof parsed.mappings !== "string"
  )
    throw new Error("Coverage executed source map is not a version 3 map: " + file);
  if (parsed.sourceRoot !== undefined && parsed.sourceRoot !== "")
    throw new Error("Coverage executed source map has unsupported sourceRoot: " + file);
  const unmappedCode =
    code.slice(0, lineStart) + "//" + " ".repeat(lastLine.length - 2) + code.slice(trimmed.length);
  return { sourceMap: parsed, unmappedCode };
};

const writeReports = (dir, map, names) => {
  mkdirSync(dir, { recursive: true });
  const ctx = reporting.createContext({ dir, coverageMap: map });
  for (const name of names) reporters.create(name).execute(ctx);
};

const aggregateMap = coverage.createCoverageMap({});
const expectedAll = [];
const reportedAll = new Set();

const mergeIntoAggregate = (inventoryMap, expectedFiles) => {
  const json = inventoryMap.toJSON();
  const keys = Object.keys(json).sort();
  const want = [...expectedFiles].sort();
  if (JSON.stringify(keys) !== JSON.stringify(want))
    throw new Error("Coverage report does not match expected inventory files");
  for (const file of keys) {
    if (reportedAll.has(file)) throw new Error("Coverage report has duplicate source across inventories: " + file);
    reportedAll.add(file);
    expectedAll.push(file);
    aggregateMap.addFileCoverage(json[file]);
  }
};

if (payload.deno) {
  const { raw, denoDir, files: denoFiles } = payload.deno;
  const urls = new Set(denoFiles.map((file) => pathToFileURL(file).href));
  const merged = v8.mergeProcessCovs(
    readdirSync(raw).map((file) => {
      const script = JSON.parse(readFileSync(join(raw, file), "utf8"));
      if (!script || typeof script !== "object" || !Array.isArray(script.functions))
        throw new Error("Coverage has invalid native V8 evidence");
      checkObservedUrl(script.url);
      return { result: urls.has(script.url) ? [script] : [] };
    }),
  );
  const denoMap = coverage.createCoverageMap({});
  for (const file of denoFiles) {
    const url = pathToFileURL(file).href;
    const emit = join(denoDir, "gen", "file", file.replace(/^\\//u, "") + ".js");
    const stat = lstatSync(emit, { throwIfNoEntry: false });
    if (!stat?.isFile() || stat.isSymbolicLink())
      throw new Error("Coverage executed transformation is missing: " + file);
    const serialized = readFileSync(emit, "utf8");
    const marker = "\\n// denoCacheMetadata=";
    const markerIndex = serialized.lastIndexOf(marker);
    if (markerIndex <= 0 || !/^\\/\\/ denoCacheMetadata=\\d+,\\d+$/u.test(serialized.slice(markerIndex + 1).trim()))
      throw new Error("Coverage executed transformation has no cache metadata: " + file);
    const runtimeCode = serialized.slice(0, markerIndex);
    if (!runtimeCode.trim()) throw new Error("Coverage executed transformation is empty: " + file);
    const { sourceMap, unmappedCode } = extractInlineMap(runtimeCode, file);
    if (
      sourceMap.sources.length !== 1 ||
      !Array.isArray(sourceMap.sourcesContent) ||
      sourceMap.sourcesContent.length !== 1 ||
      typeof sourceMap.sources[0] !== "string" ||
      typeof sourceMap.sourcesContent[0] !== "string"
    )
      throw new Error("Coverage executed transformation does not bind exactly one original source: " + file);
    const mapSource = new URL(sourceMap.sources[0], pathToFileURL(file));
    if (mapSource.protocol !== "file:" || realpathSync(fileURLToPath(mapSource)) !== realpathSync(file))
      throw new Error("Coverage executed source map does not point at the original file: " + file);
    const originalBytes = readFileSync(file);
    if (!Buffer.from(sourceMap.sourcesContent[0], "utf8").equals(originalBytes))
      throw new Error("Coverage executed transformation does not match original bytes: " + file);
    validateMappings(sourceMap, unmappedCode, sourceMap.sourcesContent[0], file);
    const measured = merged.result.find((script) => script.url === url) ?? { url, functions: [] };
    for (const fn of measured.functions) {
      if (!fn || !Array.isArray(fn.ranges))
        throw new Error("Coverage has invalid native V8 function evidence: " + file);
      for (const range of fn.ranges) {
        if (
          !range ||
          !Number.isSafeInteger(range.startOffset) ||
          !Number.isSafeInteger(range.endOffset) ||
          !Number.isSafeInteger(range.count) ||
          range.startOffset < 0 ||
          range.endOffset < range.startOffset ||
          range.count < 0 ||
          range.endOffset > runtimeCode.length
        )
          throw new Error("Coverage range exceeds executed transformation: " + file);
      }
    }
    const unmapped = await convert({
      code: unmappedCode,
      ast: await parseAstAsync(unmappedCode),
      coverage: measured,
    });
    const data = await convert({
      code: unmappedCode,
      ast: await parseAstAsync(unmappedCode),
      coverage: measured,
      sourceMap: { ...sourceMap, sources: [file], sourceRoot: "" },
    });
    const keys = Object.keys(data);
    if (keys.length !== 1 || keys[0] !== file)
      throw new Error("Coverage conversion did not bind exact original source: " + keys.join(","));
    const unmappedEntry = Object.values(unmapped)[0];
    const mappedEntry = data[file];
    const branchArms = (entry) => Object.values(entry.b).reduce((total, arms) => total + arms.length, 0);
    if (
      !unmappedEntry ||
      !mappedEntry ||
      Object.keys(mappedEntry.statementMap).length !== Object.keys(unmappedEntry.statementMap).length ||
      Object.keys(mappedEntry.fnMap).length !== Object.keys(unmappedEntry.fnMap).length ||
      Object.keys(mappedEntry.branchMap).length !== Object.keys(unmappedEntry.branchMap).length ||
      branchArms(mappedEntry) !== branchArms(unmappedEntry)
    )
      throw new Error("Coverage executed source map dropped statements/functions/branches: " + file);
    denoMap.merge(data);
  }
  writeReports(join(output, "deno"), denoMap, ["json", "json-summary", "lcovonly"]);
  mergeIntoAggregate(denoMap, denoFiles);
}

if (payload.node) {
  const { raw, inventories: nodeInventories } = payload.node;
  const rawFiles = readdirSync(raw);
  if (!rawFiles.length) throw new Error("Coverage has missing native V8 evidence");
  const allNodeUrls = new Set(
    nodeInventories.flatMap((inv) => inv.files.map((file) => pathToFileURL(file).href)),
  );
  const mergedNode = v8.mergeProcessCovs(
    rawFiles.map((file) => {
      const report = JSON.parse(readFileSync(join(raw, file), "utf8"));
      if (!report || !Array.isArray(report.result))
        throw new Error("Coverage has invalid native V8 evidence");
      for (const script of report.result) {
        if (!script || typeof script !== "object")
          throw new Error("Coverage has invalid native V8 evidence");
        checkObservedUrl(script.url);
      }
      return { result: report.result.filter((script) => allNodeUrls.has(script.url)) };
    }),
  );
  for (const inv of nodeInventories) {
    const invMap = coverage.createCoverageMap({});
    for (const file of inv.files) {
      const url = pathToFileURL(file).href;
      const code = stripTypeScriptTypes(readFileSync(file, "utf8"));
      const measured = mergedNode.result.find((script) => script.url === url) ?? { url, functions: [] };
      for (const fn of measured.functions) {
        if (!fn || !Array.isArray(fn.ranges))
          throw new Error("Coverage has invalid native V8 function evidence: " + file);
        for (const range of fn.ranges) {
          if (
            !range ||
            !Number.isSafeInteger(range.startOffset) ||
            !Number.isSafeInteger(range.endOffset) ||
            !Number.isSafeInteger(range.count) ||
            range.startOffset < 0 ||
            range.endOffset < range.startOffset ||
            range.count < 0
          )
            throw new Error("Coverage has invalid native V8 range evidence: " + file);
        }
      }
      const data = await convert({ code, ast: await parseAstAsync(code), coverage: measured });
      const keys = Object.keys(data);
      if (keys.length !== 1 || keys[0] !== file)
        throw new Error("Coverage conversion did not bind exact original source: " + keys.join(","));
      invMap.merge(data);
    }
    writeReports(join(output, inv.name), invMap, ["json", "json-summary", "lcovonly"]);
    mergeIntoAggregate(invMap, inv.files);
  }
}

if (payload.product) {
  const { report, files: productFiles } = payload.product;
  const productData = JSON.parse(readFileSync(report, "utf8"));
  if (!productData || typeof productData !== "object" || Array.isArray(productData))
    throw new Error("Coverage Vitest report is malformed");
  const expectedSet = new Set(productFiles);
  const reported = [];
  for (const file of Object.keys(productData)) {
    if (!expectedSet.has(file) || reported.includes(file))
      throw new Error("Coverage report has an unexpected source: " + file);
    reported.push(file);
  }
  if (reported.length !== productFiles.length)
    throw new Error("Coverage report omitted inventoried source");
  const productMap = coverage.createCoverageMap(productData);
  writeReports(join(output, "product"), productMap, ["json-summary", "lcovonly"]);
  mergeIntoAggregate(productMap, productFiles);
}

writeReports(output, aggregateMap, ["json", "json-summary", "lcovonly", "text"]);
`;

function parseArgs(args: string[]): { requestedMode: Mode; onlyInventory: InventoryName | null } {
  let requestedMode: Mode | undefined;
  let onlyInventory: InventoryName | undefined;
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    if (flag === "--mode" && requestedMode === undefined && VALID_MODES.includes(value as Mode)) {
      requestedMode = value as Mode;
    } else if (flag === "--only" && onlyInventory === undefined && VALID_ONLY.includes(value as InventoryName)) {
      onlyInventory = value as InventoryName;
    } else {
      throw new Error(
        "Usage: coverage.ts [--mode full|incremental|nightly] [--only deno|product|rules|node|candidate]",
      );
    }
  }
  return { requestedMode: requestedMode ?? "full", onlyInventory: onlyInventory ?? null };
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string" && entry.length > 0);
}

function parseNodeHostedScope(name: "rules" | "node", raw: unknown, fallbackTests: string[]): NodeHostedScope | null {
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw)) {
    if (!isStringArray(raw)) throw new Error(`Coverage policy has invalid ${name} inventory`);
    return { name, patterns: raw, tests: fallbackTests };
  }
  if (typeof raw === "object") {
    const record = raw as Record<string, unknown>;
    const tests = record.tests === undefined ? fallbackTests : record.tests;
    if (
      isStringArray(record.patterns) &&
      Array.isArray(tests) &&
      tests.every((e) => typeof e === "string" && e.length > 0)
    )
      return { name, patterns: record.patterns, tests };
  }
  throw new Error(`Coverage policy has invalid ${name} inventory`);
}

function parseCandidateScope(raw: unknown): CandidateScope | null {
  if (raw === undefined || raw === null) return null;
  const candidate = (typeof raw === "object" ? raw : {}) as Partial<CandidateScope>;
  if (
    typeof candidate.root !== "string" ||
    !candidate.root ||
    !isStringArray(candidate.patterns) ||
    !candidate.patterns.length ||
    !Array.isArray(candidate.members) ||
    !Array.isArray(candidate.suites)
  )
    throw new Error("Coverage policy has invalid candidate inventory");
  return candidate as CandidateScope;
}

function validateSummaryTotals(summaryPath: string): MetricTotals {
  const parsed = JSON.parse(readFileSync(summaryPath, "utf8")) as { total?: Record<string, MetricCount> };
  const total = parsed.total;
  for (const name of METRICS) {
    const counts = total?.[name];
    if (
      !counts ||
      ![counts.covered, counts.total, counts.skipped].every(Number.isSafeInteger) ||
      counts.total < 0 ||
      counts.covered < 0 ||
      counts.covered > counts.total ||
      counts.skipped !== 0
    )
      throw new Error(`Coverage has invalid or skipped ${name} counts`);
  }
  return total as MetricTotals;
}

function writeStreams(result: { stdout: string; stderr: string }): void {
  const encoder = new TextEncoder();
  Deno.stdout.writeSync(encoder.encode(result.stdout));
  Deno.stderr.writeSync(encoder.encode(result.stderr));
}

function runtimeSpecifiers(text: string): string[] {
  const specs: string[] = [];
  const stripped = text.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:])\/\/.*$/gmu, "$1");
  for (const match of stripped.matchAll(
    /\b(?:import|export)\s+type\b[^;]*?\bfrom\s*["']([^"']+)["']|\bfrom\s*["']([^"']+)["']|\b(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)|(?:^|[;\r\n\u2028\u2029}])\s*import\s*["']([^"']+)["']|\b(?:import|require)\s*\(\s*`([^`$]+)`\s*\)/gu,
  )) {
    if (match[1]) continue;
    const spec = match[2] ?? match[3] ?? match[4] ?? match[5];
    if (spec?.startsWith(".")) specs.push(spec);
  }
  return specs;
}

async function runCandidateSuites(
  root: string,
  suites: CandidateSuite[],
  workDir: string,
  nodeChildEnv: Record<string, string | undefined>,
): Promise<CandidateMeasurement> {
  const suiteWork = join(workDir, "candidate-suites");
  mkdirSync(suiteWork, { recursive: true });
  const recorded: CandidateMeasurement["suites"] = [];
  for (const suite of suites) {
    const suiteEnv: Record<string, string | undefined> = { ...nodeChildEnv };
    for (const [key, dir] of Object.entries(suite.environment ?? {})) {
      const target = join(suiteWork, dir);
      mkdirSync(target, { recursive: true });
      suiteEnv[key] = target;
    }
    if (suite.kind === "program") {
      for (const fixture of suite.fixtures ?? []) {
        const target = join(suiteWork, fixture);
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, `# ${fixture}\n\nNo obligation is named.\n`);
      }
      const res = await runOwned(
        "node",
        [join(root, suite.file), ...(suite.arguments ?? []).map((arg) => arg.replace("{owned}", suiteWork))],
        {
          cwd: suiteWork,
          env: suiteEnv,
          encoding: "utf8",
          shell: false,
          timeout: 120_000,
          maxBuffer: 8 * 1024 * 1024,
        },
      );
      writeStreams(res);
      const output = `${res.stdout}${res.stderr}`;
      if (
        res.error ||
        res.signal ||
        ![0, 1, 2].includes(res.status ?? -1) ||
        (res.status !== 2 && /unknown argument/u.test(output))
      )
        throw childFailure(`Coverage candidate measurement failed: ${suite.file}`, res);
      recorded.push({ file: suite.file, kind: suite.kind, outcome: "reported" });
      continue;
    }
    if (!suite.pattern) throw new Error(`Coverage candidate measurement suite has no name pattern: ${suite.file}`);
    const suitePath = join(root, suite.file);
    const res = await runOwned(
      "node",
      ["--test", "--test-concurrency=1", "--test-reporter=tap", `--test-name-pattern=${suite.pattern}`, suitePath],
      {
        cwd: root,
        env: suiteEnv,
        encoding: "utf8",
        shell: false,
        timeout: 600_000,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    writeStreams(res);
    const output = `${res.stdout}${res.stderr}`;
    const selected = [...output.matchAll(/^ok \d+ - (.+)$/gmu)]
      .map((match) => match[1])
      .filter((name) => name !== suite.file && name !== suitePath);
    if (res.error || res.signal || res.status !== 0 || /^not ok \d+ - /mu.test(output) || !selected.length)
      throw childFailure(`Coverage candidate measurement failed: ${suite.file}`, res);
    recorded.push({
      file: suite.file,
      kind: suite.kind,
      pattern: suite.pattern,
      outcome: "pass",
      selected: selected.length,
    });
  }
  return { suites: recorded };
}

class CoverageInfrastructureError extends Error {}

function childFailure(
  label: string,
  result: { status: number | null; signal: string | null; error?: { code?: string } },
  timeoutLabel?: string,
): Error {
  const code = result.error?.code ?? null;
  const message = `${label} (status=${String(result.status)}, signal=${String(result.signal)}, error.code=${String(code)})`;
  if (code === "ETIMEDOUT" && timeoutLabel) return new CoverageInfrastructureError(`${timeoutLabel}: ${message}`);
  return new Error(message);
}

async function main() {
  const { requestedMode, onlyInventory } = parseArgs(Deno.args);
  const fallbackReason =
    requestedMode === "incremental"
      ? "incremental coverage reuse is not activated; no trusted complete coverage ledger"
      : null;
  console.log(
    `Coverage execution: ${requestedMode} request; uncached full${onlyInventory ? ` (${onlyInventory} only)` : ""}${fallbackReason ? ` (${fallbackReason})` : ""}`,
  );
  const root = realpathSync(Deno.cwd());
  const configuredTestTimeout = Deno.env.get("COVERAGE_TEST_TIMEOUT_MS");
  const testTimeoutMs = configuredTestTimeout === undefined ? 20 * 60_000 : Number(configuredTestTimeout);
  if (!Number.isSafeInteger(testTimeoutMs) || testTimeoutMs <= 0) {
    throw new CoverageInfrastructureError("COVERAGE_TEST_TIMEOUT_MS must be a positive safe integer");
  }
  const policy = JSON.parse(readFileSync(join(root, ".superman/ci/coverage.json"), "utf8"));
  const bootstrap = JSON.parse(readFileSync(join(root, ".superman/ci/bootstrap.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));

  // Validate required Deno inventory declaration and collector attribution.
  const deno = policy.deno as Partial<DenoScope> | undefined;
  if (
    !deno ||
    typeof deno.root !== "string" ||
    !deno.root ||
    !Array.isArray(deno.patterns) ||
    !deno.patterns.length ||
    !Array.isArray(deno.members) ||
    typeof deno.collector !== "string" ||
    !deno.collector
  )
    throw new Error("Coverage policy requires a declared Deno inventory");
  const denoScope = deno as DenoScope;
  const collectorPath = realpathSync(fileURLToPath(import.meta.url));
  const collectorFile = relative(root, collectorPath);
  if (collectorFile !== denoScope.collector)
    throw new Error(`Coverage Deno collector is not the declared collector: ${collectorFile}`);
  const collectorSha256 = createHash("sha256").update(readFileSync(collectorPath)).digest("hex");

  // Validate exact pinned development tools and policy thresholds.
  const nodeVersion = nodeRuntimeVersion({ ...Deno.env.toObject() });
  if (![nodeVersion, nodeVersion.split(".")[0]].includes(bootstrap.tools.node))
    throw new Error("Coverage Node pin mismatch");
  const actualC8 = JSON.parse(readFileSync(join(root, "node_modules", "c8", "package.json"), "utf8")).version;
  if (actualC8 !== "12.0.0" || bootstrap.tools.c8 !== actualC8 || pkg.devDependencies.c8 !== actualC8)
    throw new Error("Coverage c8 pin mismatch");
  for (const [name, pin] of [
    ["vitest", "vitest"],
    ["@vitest/coverage-v8", "coverageV8"],
  ] as const) {
    const version = JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version;
    if (version !== "5.1.2" || pkg.devDependencies[name] !== version || bootstrap.tools[pin] !== version)
      throw new Error(`Coverage ${name} pin mismatch`);
  }
  if (
    policy.version !== 1 ||
    policy.target !== 100 ||
    !METRICS.every(
      (name) => Number.isFinite(policy.minimum?.[name]) && policy.minimum[name] >= 90 && policy.minimum[name] <= 100,
    )
  )
    throw new Error("Coverage policy requires at least 90% in every metric and a 100% target");
  if (
    !Array.isArray(policy.exclude) ||
    JSON.stringify([...policy.exclude].sort()) !== JSON.stringify([...REVIEWED_EXCLUSIONS].sort())
  )
    throw new Error("Coverage exclusions require reviewed test-only modeling");

  // Parse optional inventories cleanly from coverage.json.
  const productPatterns: string[] = policy.product === undefined ? [] : policy.product;
  if (!Array.isArray(productPatterns)) throw new Error("Coverage policy has invalid product inventory");
  const defaultTests: string[] = Array.isArray(policy.tests) ? policy.tests : [];
  const rulesScope = parseNodeHostedScope(
    "rules",
    policy.rules,
    Array.isArray(policy.ruleTests) ? policy.ruleTests : defaultTests,
  );
  const nodeScope = parseNodeHostedScope(
    "node",
    policy.node,
    Array.isArray(policy.nodeTests) ? policy.nodeTests : defaultTests,
  );
  const candidateScope = parseCandidateScope(policy.candidate);

  if (
    onlyInventory &&
    ((onlyInventory === "rules" && !rulesScope) ||
      (onlyInventory === "node" && !nodeScope) ||
      (onlyInventory === "candidate" && !candidateScope))
  )
    throw new Error(`Coverage policy does not declare inventory: ${onlyInventory}`);

  const env = fixtureEnvironment();
  const revision = () =>
    execFileSync("git", ["rev-parse", "--verify", "HEAD^{commit}"], {
      cwd: root,
      env,
      encoding: "utf8",
      shell: false,
    }).trim();
  const inventory = () =>
    execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      env,
      encoding: "utf8",
      shell: false,
    })
      .split("\0")
      .filter(Boolean);
  const fingerprint = () =>
    createHash("sha256")
      .update(revision())
      .update(
        JSON.stringify(
          inventory().map((file) => {
            const stat = lstatSync(join(root, file));
            const bytes = stat.isSymbolicLink()
              ? Buffer.from(readlinkSync(join(root, file)))
              : readFileSync(join(root, file));
            return [file, stat.mode, createHash("sha256").update(bytes).digest("hex")];
          }),
        ),
      )
      .digest("hex");

  const before = fingerprint();
  const files = inventory();
  const inScope = (file: string, patterns: string[]) => patterns.some((glob: string) => matchesGlob(file, glob));
  const excluded = (file: string) =>
    file.endsWith(".test.ts") ||
    file.endsWith(".d.ts") ||
    (policy.exclude as string[]).some((entry: string) => matchesGlob(file, entry));

  // Validate Deno inventory completeness in both directions.
  for (const member of denoScope.members) {
    if (!files.includes(member)) throw new Error(`Coverage Deno inventory is missing a declared member: ${member}`);
    if (!lstatSync(join(root, member)).isFile()) throw new Error(`Coverage source must be a regular file: ${member}`);
    if (!inScope(member, denoScope.patterns))
      throw new Error(`Coverage Deno inventory member matches no declared scope: ${member}`);
  }
  const denoDiscovered = files.filter(
    (file) => file.startsWith(`${denoScope.root}/`) && /\.[cm]?[jt]sx?$/u.test(file) && !excluded(file),
  );
  for (const file of denoDiscovered) {
    if (!denoScope.members.includes(file)) throw new Error(`Coverage scope does not model source file: ${file}`);
  }
  const denoFiles = [...denoScope.members];

  // Validate optional candidate inventory when present in coverage.json.
  const candidateFiles: string[] = [];
  const validateCandidateManifest = () => {
    if (!candidateScope) return;
    if (
      candidateFiles.length !== candidateScope.members.length ||
      !candidateFiles.every((file) => candidateScope.members.includes(file))
    )
      throw new Error(
        `Coverage candidate inventory does not match its manifest: resolved ${candidateFiles.length} of ${candidateScope.members.length} declared members`,
      );
  };
  if (candidateScope) {
    if (!existsSync(join(root, candidateScope.root)))
      throw new Error(`Coverage candidate inventory is missing its declared root: ${candidateScope.root}`);
    for (const member of candidateScope.members) {
      if (!files.includes(member))
        throw new Error(`Coverage candidate inventory is missing a declared member: ${member}`);
      if (!inScope(member, candidateScope.patterns))
        throw new Error(`Coverage candidate inventory member matches no declared scope: ${member}`);
    }
    for (const suite of candidateScope.suites) {
      if (!suite || typeof suite.file !== "string" || !files.includes(suite.file))
        throw new Error(`Coverage candidate measurement suite is missing: ${suite?.file}`);
    }
    candidateFiles.push(
      ...files.filter((file) => inScope(file, candidateScope.patterns) && !excluded(file) && !denoFiles.includes(file)),
    );
    validateCandidateManifest();
  }

  // Resolve Node-hosted (`rules`, `node`) and `product` inventories disjointly.
  const rulesFiles = rulesScope
    ? files.filter(
        (file) =>
          inScope(file, rulesScope.patterns) &&
          !excluded(file) &&
          !denoFiles.includes(file) &&
          !candidateFiles.includes(file),
      )
    : [];
  const nodeFiles = nodeScope
    ? files.filter(
        (file) =>
          inScope(file, nodeScope.patterns) &&
          !excluded(file) &&
          !denoFiles.includes(file) &&
          !candidateFiles.includes(file) &&
          !rulesFiles.includes(file),
      )
    : [];
  const productFiles = files.filter(
    (file) =>
      inScope(file, productPatterns) &&
      !excluded(file) &&
      !denoFiles.includes(file) &&
      !candidateFiles.includes(file) &&
      !rulesFiles.includes(file) &&
      !nodeFiles.includes(file),
  );

  // Runtime reached through an excluded module is still runtime: walk static/dynamic
  // relative imports and child-script test spawns across all declared inventories.
  const attributeExcluded = (resolved: string) => {
    if (candidateScope && inScope(resolved, candidateScope.patterns)) candidateFiles.push(resolved);
    else if (inScope(resolved, denoScope.patterns))
      throw new Error(`Coverage scope does not model runtime-reachable excluded module: ${resolved}`);
    else if (rulesScope && inScope(resolved, rulesScope.patterns)) rulesFiles.push(resolved);
    else if (nodeScope && inScope(resolved, nodeScope.patterns)) nodeFiles.push(resolved);
    else if (inScope(resolved, productPatterns)) productFiles.push(resolved);
    else throw new Error(`Coverage scope does not model runtime-reachable excluded module: ${resolved}`);
  };
  const reached = new Set<string>([...denoFiles, ...candidateFiles, ...rulesFiles, ...nodeFiles, ...productFiles]);
  const walk = [...reached];
  for (const file of files) {
    const fullPath = join(root, file);
    if (!/\.[cm]?[jt]sx?$/u.test(file) || !lstatSync(fullPath).isFile() || lstatSync(fullPath).isSymbolicLink())
      continue;
    const stripped = readFileSync(fullPath, "utf8")
      .replace(/\/\*[\s\S]*?\*\//gu, "")
      .replace(/(^|[^:])\/\/.*$/gmu, "$1");
    for (const match of stripped.matchAll(
      /\b(?:execFileSync|spawnSync|execFile|spawn)\s*\([^;\n]*["']([^"'\\]*\.test\.ts)/gu,
    )) {
      const resolved = normalize(match[1]);
      if (resolved.startsWith("../") || isAbsolute(resolved) || !files.includes(resolved) || reached.has(resolved))
        continue;
      reached.add(resolved);
      walk.push(resolved);
      if (excluded(resolved)) attributeExcluded(resolved);
    }
  }
  for (let file = walk.shift(); file !== undefined; file = walk.shift()) {
    const fullPath = join(root, file);
    if (!lstatSync(fullPath).isFile() || lstatSync(fullPath).isSymbolicLink()) continue;
    for (const spec of runtimeSpecifiers(readFileSync(fullPath, "utf8"))) {
      const base = normalize(join(dirname(file), spec));
      const resolved = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}.cjs`].find((path) =>
        files.includes(path),
      );
      if (!resolved || reached.has(resolved)) continue;
      reached.add(resolved);
      walk.push(resolved);
      if (excluded(resolved)) attributeExcluded(resolved);
    }
  }
  validateCandidateManifest();

  // Fail closed on any tracked file unmodeled by declared scopes or exclusions.
  const allInventoried = [...denoFiles, ...candidateFiles, ...rulesFiles, ...nodeFiles, ...productFiles];
  const declaredScopes = [
    ...denoScope.patterns,
    ...productPatterns,
    ...(rulesScope?.patterns ?? []),
    ...(nodeScope?.patterns ?? []),
    ...(candidateScope?.patterns ?? []),
  ];
  for (const file of files) {
    if (excluded(file)) continue;
    if (allInventoried.includes(file) || inScope(file, declaredScopes)) continue;
    if (/\.[cm]?[jt]sx?$/u.test(file)) throw new Error(`Coverage scope does not model source file: ${file}`);
    const fullPath = join(root, file);
    const stat = lstatSync(fullPath);
    if (
      stat.isFile() &&
      file === REVIEWED_HOOK_ASSET &&
      createHash("sha256").update(readFileSync(fullPath)).digest("hex") === REVIEWED_HOOK_SHA256
    )
      continue;
    if (
      stat.isFile() &&
      ((stat.mode & 0o111) !== 0 ||
        readFileSync(fullPath, "utf8").startsWith("#!") ||
        (!extname(file) && ![".gitignore", ".npmrc", "CODEOWNERS", "LICENSE", "NOTICE"].includes(file)))
    )
      throw new Error(`Coverage scope does not model repository runtime code: ${file}`);
  }

  // Validate every inventoried source file: regular file, no source map directive, no suppression.
  for (const file of allInventoried) {
    const fullPath = join(root, file);
    const stat = lstatSync(fullPath);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`Coverage source must be a regular file: ${file}`);
    const text = readFileSync(fullPath, "utf8");
    if (/(?:\/\/[#@]?|\/\*[#@]?)\s*sourceMappingURL\s*=/u.test(text))
      throw new Error(`Coverage source maps require reviewed input modeling: ${file}`);
    if (
      /\/[/*]\*?\s*(?:(?:[c|v]8|istanbul)\s+ignore\b|node:coverage\s+(?:ignore|disable|enable)\b)|(?:[cv]8|istanbul|node:coverage)\s+ignore\s+(?:start|stop)\b/u.test(
        text,
      )
    )
      throw new Error(`Coverage suppression is forbidden: ${file}`);
  }

  const modeled = [
    ...new Set([...allInventoried, ...files.filter((file) => !excluded(file) && inScope(file, declaredScopes))]),
  ];

  // Determine active inventories and validate their test surfaces.
  const want = (name: InventoryName) => onlyInventory === null || onlyInventory === name;
  const runDeno = want("deno");
  const runRules = want("rules") && rulesFiles.length > 0;
  const runNode = want("node") && nodeFiles.length > 0;
  const runCandidate = want("candidate") && candidateFiles.length > 0;
  const runProduct = want("product") && productFiles.length > 0;
  const productNa = want("product") && policy.product !== undefined && productFiles.length === 0;

  const denoTests = denoScope.tests
    ? files.filter((file) => inScope(file, denoScope.tests as string[]))
    : files.filter((file) => file.startsWith(`${denoScope.root}/tests/`) && file.endsWith(".test.ts"));
  if (runDeno && (!denoFiles.length || !denoTests.length))
    throw new Error("Coverage requires source inventory and process tests");

  const rulesTests =
    runRules && rulesScope ? files.filter((file) => inScope(file, rulesScope.tests) && !rulesFiles.includes(file)) : [];
  if (runRules && !rulesTests.length) throw new Error("Coverage requires process tests for rules");

  const nodeTests =
    runNode && nodeScope ? files.filter((file) => inScope(file, nodeScope.tests) && !nodeFiles.includes(file)) : [];
  if (runNode && !nodeTests.length) throw new Error("Coverage requires process tests for node");

  const productTests = runProduct
    ? files.filter((file) => inScope(file, bootstrap.test.files) && !productFiles.includes(file))
    : [];
  if (runProduct && !productTests.length) throw new Error("Coverage product source exists without tests");

  const parent = join(root, ".superman-ci");
  if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) throw new Error("Coverage output cannot be an alias");
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, "coverage-deno-"));
  const denoRaw = join(directory, "v8");
  const denoDir = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-emit-")));
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "superman-cov-work-")));
  const nodeRaw = join(workDir, "node-v8");
  const vitestOut = join(workDir, "vitest-coverage.json");
  const vitestReportsDir = join(workDir, "vitest-reports");
  const subdirs = ["deno", "product", "rules", "node", "candidate"].map((name) => join(directory, name));
  const safeOutput = () => {
    for (const path of [parent, directory, denoRaw, ...subdirs]) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path))
        throw new Error("Coverage output cannot be an alias");
    }
    for (const scope of [directory, ...subdirs]) {
      for (const name of ["coverage-final.json", "coverage-summary.json", "lcov.info", "coverage-receipt.json"]) {
        const stat = lstatSync(join(scope, name), { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1))
          throw new Error("Coverage output cannot be an alias");
      }
    }
  };

  const assertClean = () => {
    if (fingerprint() !== before) throw new Error("Coverage inputs changed; caller changes were preserved");
    safeOutput();
  };

  const testConcurrency = policy.testConcurrency ?? 1;
  const activeSources = [
    ...(runDeno ? denoFiles : []),
    ...(runRules ? rulesFiles : []),
    ...(runNode ? nodeFiles : []),
    ...(runCandidate ? candidateFiles : []),
    ...(runProduct ? productFiles : []),
  ];
  let candidateMeasurement: CandidateMeasurement | null = null;
  const baseChildEnv: Record<string, string | undefined> = { ...env };
  delete baseChildEnv.DENO_COVERAGE_DIR;
  delete baseChildEnv.DENO_DIR;
  delete baseChildEnv.NODE_OPTIONS;
  delete baseChildEnv.NODE_TEST_CONTEXT;
  delete baseChildEnv.NODE_V8_COVERAGE;

  try {
    if (runDeno) {
      mkdirSync(denoRaw);
      const denoSourcePaths = denoFiles.map((file) => join(root, file));
      const emitEnv: Record<string, string | undefined> = {
        ...baseChildEnv,
        DENO_DIR: denoDir,
        DENO_NO_UPDATE_CHECK: "1",
        DENO_NO_PACKAGE_JSON: "1",
      };
      const emitted = await runOwned(
        Deno.execPath(),
        ["cache", "--no-config", "--no-lock", "--no-npm", "--no-remote", ...denoSourcePaths],
        {
          cwd: root,
          env: emitEnv,
          encoding: "utf8",
          shell: false,
          timeout: 10 * 60_000,
          maxBuffer: 32 * 1024 * 1024,
        },
      );
      writeStreams(emitted);
      if (emitted.error || emitted.signal || emitted.status !== 0)
        throw childFailure("Coverage Deno emit failed", emitted);
      const denoTestResult = await runOwned(
        "node",
        ["--test", `--test-concurrency=${testConcurrency}`, "--test-reporter=tap", ...denoTests],
        {
          cwd: root,
          env: { ...emitEnv, DENO_COVERAGE_DIR: denoRaw },
          encoding: "utf8",
          shell: false,
          timeout: testTimeoutMs,
          maxBuffer: 32 * 1024 * 1024,
        },
      );
      writeStreams(denoTestResult);
      if (denoTestResult.error || denoTestResult.signal || denoTestResult.status !== 0)
        throw childFailure("Coverage process tests failed", denoTestResult, "Coverage test-process timeout");
      assertClean();
    }

    if (runRules || runNode || runCandidate) {
      mkdirSync(nodeRaw, { recursive: true });
      const nodeChildEnv: Record<string, string | undefined> = { ...baseChildEnv, NODE_V8_COVERAGE: nodeRaw };
      const uniqueNodeTests = [...new Set([...rulesTests, ...nodeTests])];
      if (uniqueNodeTests.length) {
        const nodeTestResult = await runOwned(
          "node",
          ["--test", `--test-concurrency=${testConcurrency}`, "--test-reporter=tap", ...uniqueNodeTests],
          {
            cwd: root,
            env: nodeChildEnv,
            encoding: "utf8",
            shell: false,
            timeout: testTimeoutMs,
            maxBuffer: 32 * 1024 * 1024,
          },
        );
        writeStreams(nodeTestResult);
        if (nodeTestResult.error || nodeTestResult.signal || nodeTestResult.status !== 0)
          throw childFailure("Coverage Node process tests failed", nodeTestResult, "Coverage test-process timeout");
      }
      if (runCandidate && candidateScope) {
        candidateMeasurement = await runCandidateSuites(root, candidateScope.suites, workDir, nodeChildEnv);
      }
      assertClean();
    }

    if (runProduct) {
      mkdirSync(vitestReportsDir, { recursive: true });
      const vitestResult = await runOwned(
        "node",
        [
          "--input-type=module",
          "--eval",
          VITEST_HOST,
          JSON.stringify([productTests, productFiles, vitestReportsDir, vitestOut]),
        ],
        {
          cwd: root,
          env: baseChildEnv,
          encoding: "utf8",
          shell: false,
          timeout: 10 * 60_000,
          maxBuffer: 32 * 1024 * 1024,
        },
      );
      writeStreams(vitestResult);
      if (vitestResult.error || vitestResult.signal || vitestResult.status !== 0)
        throw childFailure("Coverage Vitest tests failed", vitestResult);
      assertClean();
      const vitestStat = lstatSync(vitestOut, { throwIfNoEntry: false });
      if (!vitestStat?.isFile() || vitestStat.isSymbolicLink() || vitestStat.nlink !== 1)
        throw new Error("Coverage Vitest report is missing");
      const rawProduct = readFileSync(vitestOut, "utf8");
      mkdirSync(join(directory, "product"), { recursive: true });
      writeFileSync(join(directory, "product/coverage-final.json"), rawProduct);
    }

    if (activeSources.length) {
      const nodeInventories: Array<{ name: string; files: string[] }> = [];
      if (runRules) nodeInventories.push({ name: "rules", files: rulesFiles.map((file) => join(root, file)) });
      if (runNode) nodeInventories.push({ name: "node", files: nodeFiles.map((file) => join(root, file)) });
      if (runCandidate)
        nodeInventories.push({ name: "candidate", files: candidateFiles.map((file) => join(root, file)) });

      const conversionPayload = {
        root,
        output: directory,
        tracked: files,
        modeled,
        excludePatterns: policy.exclude,
        deno: runDeno ? { raw: denoRaw, denoDir, files: denoFiles.map((file) => join(root, file)) } : null,
        node: nodeInventories.length ? { raw: nodeRaw, inventories: nodeInventories } : null,
        product: runProduct
          ? {
              report: join(directory, "product/coverage-final.json"),
              files: productFiles.map((file) => join(root, file)),
            }
          : null,
      };
      const converted = await runOwned(
        "node",
        ["--input-type=module", "--eval", CONVERSION_HOST, JSON.stringify(conversionPayload)],
        {
          cwd: root,
          env: baseChildEnv,
          encoding: "utf8",
          shell: false,
          timeout: 10 * 60_000,
          maxBuffer: 32 * 1024 * 1024,
        },
      );
      writeStreams(converted);
      if (converted.error || converted.signal || converted.status !== 0)
        throw childFailure("Coverage conversion host failed", converted);
      assertClean();
    }
  } finally {
    rmSync(denoDir, { recursive: true, force: true });
    rmSync(workDir, { recursive: true, force: true });
    rmSync(denoRaw, { recursive: true, force: true });
  }

  const inventories: Record<string, InventoryReport> = {};
  const measured: Array<{ name: InventoryName; total: MetricTotals }> = [];
  const measuredNames: InventoryName[] = [];
  if (runDeno) measuredNames.push("deno");
  if (runProduct) measuredNames.push("product");
  if (runRules) measuredNames.push("rules");
  if (runNode) measuredNames.push("node");
  if (runCandidate) measuredNames.push("candidate");

  for (const name of measuredNames) {
    const scope = join(directory, name);
    const invTotal = validateSummaryTotals(join(scope, "coverage-summary.json"));
    const invFiles = Object.keys(JSON.parse(readFileSync(join(scope, "coverage-final.json"), "utf8"))).length;
    inventories[name] = { files: invFiles, total: invTotal };
    measured.push({ name, total: invTotal });
  }
  if (productNa) {
    inventories.product = { status: "n/a", files: 0, total: null };
    console.log("Coverage product inventory: n/a (no product sources)");
  }

  const total: MetricTotals = activeSources.length
    ? validateSummaryTotals(join(directory, "coverage-summary.json"))
    : (Object.fromEntries(
        METRICS.map((name) => [name, { total: 0, covered: 0, skipped: 0, pct: 100 }]),
      ) as MetricTotals);

  // Every active measured inventory is hard-enforced >=90% across all four metrics.
  const failures: string[] = [];
  for (const { name, total: invTotal } of measured) {
    for (const metric of METRICS) {
      const counts = invTotal[metric];
      if (counts.covered * 100 < policy.minimum[metric] * counts.total)
        failures.push(`${metric} ${counts.pct}% (${name})`);
    }
  }

  writeFileSync(
    join(directory, "coverage-receipt.json"),
    `${JSON.stringify(
      {
        schema: "superman.coverage/1",
        mergeAuthority: "none",
        requestedMode,
        execution: "full",
        cachedFiles: 0,
        fallbackReason,
        ...(onlyInventory ? { selectedInventory: onlyInventory } : {}),
        evaluatedSha: revision(),
        platform: `${Deno.build.os}-${
          Deno.build.arch === "aarch64" ? "arm64" : Deno.build.arch === "x86_64" ? "x64" : Deno.build.arch
        }`,
        minimum: policy.minimum,
        target: policy.target,
        testConcurrency,
        inputsHash: before,
        sources: [...activeSources].sort(),
        collector: { file: collectorFile, sha256: collectorSha256 },
        tools: {
          node: `v${nodeVersion}`,
          deno: Deno.version.deno,
          c8: actualC8,
          vitest: "5.1.2",
          coverageV8: "5.1.2",
          conversion: "ast-v8-to-istanbul (locked, Node conversion host)",
        },
        inventories,
        candidateMeasurement,
        denoMeasurement: null,
        total,
        carriedObligations: [],
        verdict: failures.length ? "fail" : "pass",
      },
      null,
      2,
    )}\n`,
  );
  console.log(`Coverage reports: ${directory}`);
  if (failures.length) {
    console.log(`Coverage below 90%: ${failures.join(", ")}`);
    Deno.exitCode = 1;
  } else {
    console.log("Coverage: pass (minimum 90% in every metric; target 100%)");
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  Deno.exitCode = error instanceof CoverageInfrastructureError ? 2 : 1;
}
