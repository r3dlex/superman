export const PRODUCT_TEST_HOST = `
import { writeFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import { createVitest } from "vitest/node";

const { tests, include, reportsDirectory, output } = JSON.parse(await text(process.stdin));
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
  writeFileSync(output, JSON.stringify(coverage));
} finally {
  await context.close();
}
`;

export const CONVERSION_HOST = `
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { createRequire, stripTypeScriptTypes } from "node:module";
import { isAbsolute, join, relative, sep } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.resolve("c8"));
const coverage = require("istanbul-lib-coverage");
const reporting = require("istanbul-lib-report");
const reporters = require("istanbul-reports");
const v8 = require("@bcoe/v8-coverage");
const v8Require = createRequire(import.meta.resolve("@vitest/coverage-v8"));
const { convert } = await import(pathToFileURL(v8Require.resolve("ast-v8-to-istanbul")).href);
const { parseAstAsync } = await import(pathToFileURL(v8Require.resolve("vite")).href);

const payload = JSON.parse(await text(process.stdin));
const { root, output } = payload;
const trackedSet = new Set(payload.tracked);
const allowedSet = new Set(payload.allowed);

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
    !allowedSet.has(owned)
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

const writeReports = (dir, map, extra = []) => {
  mkdirSync(dir, { recursive: true });
  const ctx = reporting.createContext({ dir, coverageMap: map });
  for (const name of ["json", "json-summary", "lcovonly", ...extra]) reporters.create(name).execute(ctx);
};

const checkRanges = (measured, limit, file) => {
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
        range.endOffset > limit
      )
        throw new Error("Coverage range exceeds executed transformation: " + file);
    }
  }
};

const aggregateMap = coverage.createCoverageMap({});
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
    aggregateMap.addFileCoverage(json[file]);
  }
};

if (payload.deno) {
  const { raw, emitted, files: denoFiles } = payload.deno;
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
    const emit = join(emitted, "gen", "file", file.replace(/^\\//u, "") + ".js");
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
    checkRanges(measured, runtimeCode.length, file);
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
  writeReports(join(output, "deno"), denoMap);
  mergeIntoAggregate(denoMap, denoFiles);
}

if (payload.node) {
  const { raw, files: nodeFiles } = payload.node;
  const rawFiles = readdirSync(raw);
  if (!rawFiles.length) throw new Error("Coverage has missing native V8 evidence");
  const urls = new Set(nodeFiles.map((file) => pathToFileURL(file).href));
  const merged = v8.mergeProcessCovs(
    rawFiles.map((file) => {
      const report = JSON.parse(readFileSync(join(raw, file), "utf8"));
      if (!report || !Array.isArray(report.result))
        throw new Error("Coverage has invalid native V8 evidence");
      for (const script of report.result) {
        if (!script || typeof script !== "object")
          throw new Error("Coverage has invalid native V8 evidence");
        checkObservedUrl(script.url);
      }
      return { result: report.result.filter((script) => urls.has(script.url)) };
    }),
  );
  const nodeMap = coverage.createCoverageMap({});
  for (const file of nodeFiles) {
    const url = pathToFileURL(file).href;
    const code = stripTypeScriptTypes(readFileSync(file, "utf8"));
    const measured = merged.result.find((script) => script.url === url) ?? { url, functions: [] };
    checkRanges(measured, Number.MAX_SAFE_INTEGER, file);
    const data = await convert({ code, ast: await parseAstAsync(code), coverage: measured });
    const keys = Object.keys(data);
    if (keys.length !== 1 || keys[0] !== file)
      throw new Error("Coverage conversion did not bind exact original source: " + keys.join(","));
    nodeMap.merge(data);
  }
  writeReports(join(output, "node"), nodeMap);
  mergeIntoAggregate(nodeMap, nodeFiles);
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
  writeReports(join(output, "product"), productMap);
  mergeIntoAggregate(productMap, productFiles);
}

writeReports(output, aggregateMap, ["text"]);
`;
