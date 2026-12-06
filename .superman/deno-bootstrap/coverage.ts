#!/usr/bin/env deno
// The operational Deno root's coverage collector.
//
// The mechanism is the Node original's proven one: a declared, complete
// inventory of the root's own source files; the root's own process suites as
// the measured surface; the locked AST converter for complete, source-bound
// denominators; four independent metric floors; and a receipt that names every
// input, tool and total. The inventory is the reviewed policy's own
// declaration, the receipt names the collector that wrote it, and the verdict
// is the truth about the measurement this run made. The exit status tells the
// same truth: a floor shortfall ends the run non-zero, after the receipt is
// written, because the gate binds the receipt and never the exit status.
//
// Node is used only as the bounded measured conversion and tool host: it runs
// the process suites and performs the AST conversion over Deno's byte-for-byte
// verified SWC emit and inline V3 source map. No Deno-side module imports or
// spawns the Node implementation for operational behavior.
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

/**
 * The declared inventory of the operational Deno root.
 *
 * The root, its scope patterns and its member list are read from the
 * reviewed coverage policy: that policy is the one declaration of the Deno
 * inventory, and the Node gate resolves the same declaration, so the two
 * hosts cannot drift apart.
 *
 * The manifest is complete in both directions: a declared member that is
 * absent from the tree is refused, and a source file in the root that the
 * manifest does not declare is refused by name. The inventory can therefore
 * never grow or shrink past what it declares.
 */
type DenoScope = {
  root: string;
  patterns: string[];
  members: string[];
  collector: string;
};

/**
 * The bounded measured conversion host.
 *
 * The AST conversion has no reviewed Deno-side implementation, so it stays on
 * the Node side as a measured conversion host: one process, one fixed argument
 * vector, the locked converter packages, and no repository logic. It reads the
 * raw V8 evidence, verifies Deno's cached SWC emit and inline V3 source map
 * byte-for-byte against each inventoried original file, and writes the
 * coverage map and its summary.
 */
const CONVERSION_HOST = `
import { createRequire } from "node:module";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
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

const [raw, inventory, output, root, tracked, modeled, excludePatterns, denoDir] = JSON.parse(process.argv[1]);
const trackedSet = new Set(tracked);
const modeledSet = new Set(modeled);
const excluded = (file) =>
  file.endsWith(".test.ts") ||
  file.endsWith(".d.ts") ||
  excludePatterns.some((entry) => matchesGlob(file, entry));
const urls = new Set(inventory.map((file) => pathToFileURL(file).href));
const merged = v8.mergeProcessCovs(
  readdirSync(raw).map((file) => {
    const script = JSON.parse(readFileSync(join(raw, file), "utf8"));
    if (!script || typeof script !== "object" || !Array.isArray(script.functions))
      throw new Error("Coverage has invalid native V8 evidence");
    if (typeof script.url !== "string") throw new Error("Coverage has invalid native V8 script identity");
    if (script.url.startsWith("file:")) {
      const path = fileURLToPath(script.url);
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
    }
    return { result: urls.has(script.url) ? [script] : [] };
  }),
);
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
  const payload = dataUri[1];
  const decoded = Buffer.from(payload, "base64");
  if (payload.length % 4 !== 0 || decoded.toString("base64") !== payload)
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
const map = coverage.createCoverageMap({});
for (const file of inventory) {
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
  // Fail closed: no source map can replace or shorten the inventoried original bytes.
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
  map.merge(data);
}
mkdirSync(output, { recursive: true });
const context = reporting.createContext({ dir: output, coverageMap: map });
for (const name of ["json", "json-summary", "lcovonly", "text"]) reporters.create(name).execute(context);
`;

/** The four independent metrics the mechanism reports. */
const METRICS = ["lines", "statements", "branches", "functions"] as const;

async function main() {
  const args = Deno.args;
  if (
    args.length &&
    (args.length !== 2 || args[0] !== "--mode" || !["full", "incremental", "nightly"].includes(args[1]))
  )
    throw new Error("Usage: coverage.ts [--mode full|incremental|nightly]");
  const requestedMode = args[1] ?? "full";
  const fallbackReason =
    requestedMode === "incremental"
      ? "incremental coverage reuse is not activated; no trusted complete coverage ledger"
      : null;
  console.log(
    `Coverage execution: ${requestedMode} request; uncached full${fallbackReason ? ` (${fallbackReason})` : ""}`,
  );
  const root = realpathSync(Deno.cwd());
  const policy = JSON.parse(readFileSync(join(root, ".superman/ci/coverage.json"), "utf8"));
  const bootstrap = JSON.parse(readFileSync(join(root, ".superman/ci/bootstrap.json"), "utf8"));
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  // The Deno inventory's scope is the policy's declaration: the collector
  // resolves it the way the Node gate resolves it, so the two hosts measure
  // the same scope and refuse the same drift.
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
  // The collector attributes its own measurement: the receipt names the
  // collector file and its digest, so the gate can bind a receipt to the
  // collector revision that produced it instead of to a receipt it cannot
  // attribute.
  const collectorPath = realpathSync(fileURLToPath(import.meta.url));
  const collectorFile = relative(root, collectorPath);
  if (collectorFile !== denoScope.collector)
    throw new Error(`Coverage Deno collector is not the declared collector: ${collectorFile}`);
  const collectorSha256 = createHash("sha256").update(readFileSync(collectorPath)).digest("hex");
  // The Node runtime that executes the tool host and the conversion is
  // identified explicitly, so the recorded identity is the one that runs them.
  const nodeVersion = nodeRuntimeVersion({ ...Deno.env.toObject() });
  if (![nodeVersion, nodeVersion.split(".")[0]].includes(bootstrap.tools.node))
    throw new Error("Coverage Node pin mismatch");
  const actual = JSON.parse(readFileSync(join(root, "node_modules", "c8", "package.json"), "utf8")).version;
  if (actual !== "12.0.0" || bootstrap.tools.c8 !== actual || pkg.devDependencies.c8 !== actual)
    throw new Error("Coverage c8 pin mismatch");
  for (const [name, pin] of [
    ["vitest", "vitest"],
    ["@vitest/coverage-v8", "coverageV8"],
  ] as const) {
    const version = JSON.parse(readFileSync(join(root, "node_modules", name, "package.json"), "utf8")).version;
    if (version !== "5.0.5" || pkg.devDependencies[name] !== version || bootstrap.tools[pin] !== version)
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
  // Exclusions are reviewed test-only modeling, exactly as the Node original
  // reviews them: the declared list must equal the reviewed list, so adding
  // or removing a path is a reviewed policy change. `test/**` is the test
  // support bootstrap.json declares. The twin keeps its own copy on purpose:
  // it stands alone once the Node evaluator retires at A1, so until then a
  // change to the list edits both collectors.
  const reviewedExclusions = [
    "**/*.d.ts",
    "**/*.test.ts",
    "test/**",
    ".superman/ci/raw-fixture.ts",
    ".superman/ci/critical/fixture-context.ts",
    ".superman/deno-bootstrap/critical/bridge.ts",
    ".superman/deno-bootstrap/critical/vitest.config.mjs",
    "vitest.config.ts",
    "vitest.config.stryker.ts",
  ];
  if (JSON.stringify([...policy.exclude].sort()) !== JSON.stringify([...reviewedExclusions].sort()))
    throw new Error("Coverage exclusions require reviewed test-only modeling");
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
            const stat = lstatSync(file);
            const bytes = stat.isSymbolicLink() ? Buffer.from(readlinkSync(file)) : readFileSync(file);
            return [file, stat.mode, createHash("sha256").update(bytes).digest("hex")];
          }),
        ),
      )
      .digest("hex");
  const before = fingerprint();
  const files = inventory();
  // The scope is resolved exactly as the Node gate resolves it: the
  // declared patterns, minus the reviewed exclusions.
  const inScope = (file: string, patterns: string[]) => patterns.some((glob: string) => matchesGlob(file, glob));
  const excluded = (file: string) =>
    file.endsWith(".test.ts") ||
    file.endsWith(".d.ts") ||
    (policy.exclude ?? []).some((entry: string) => matchesGlob(file, entry));
  // The declared inventory is complete in both directions.
  for (const member of denoScope.members) {
    if (!files.includes(member)) throw new Error(`Coverage Deno inventory is missing a declared member: ${member}`);
    if (!lstatSync(join(root, member)).isFile()) throw new Error(`Coverage source must be a regular file: ${member}`);
    if (!inScope(member, denoScope.patterns))
      throw new Error(`Coverage Deno inventory member matches no declared scope: ${member}`);
  }
  // Every source file in the declared root that the manifest does not
  // declare is refused by name: the scope can never grow past what the
  // policy declares. The reviewed exclusions are honoured, so an excluded
  // file is not a source file here either.
  const denoFiles = files.filter(
    (file) => file.startsWith(`${denoScope.root}/`) && /\.[cm]?[jt]sx?$/u.test(file) && !excluded(file),
  );
  for (const file of denoFiles) {
    if (!denoScope.members.includes(file)) throw new Error(`Coverage scope does not model source file: ${file}`);
  }
  // Runtime reached through an excluded module is still runtime, as the Node
  // original walks it: follow static imports, dynamic imports or requires of a
  // fixed path, and spawned child scripts naming a test file. Node measures
  // such a module in the node or product scope its path matches and refuses any
  // other: a candidate or Deno path is undeclared in its manifest.
  const runtimeSpecifiers = (text: string) => {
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
  };
  const measuredByNode = (file: string) => inScope(file, [...(policy.node ?? []), ...(policy.product ?? [])]);
  const reached = new Set<string>(denoScope.members);
  const walk = [...denoScope.members];
  // A child script is runtime even when its name looks like a test. Node resolves
  // that argument from the repository root, not from the spawning file.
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
      if (excluded(resolved) && !measuredByNode(resolved))
        throw new Error(`Coverage scope does not model runtime-reachable excluded module: ${resolved}`);
    }
  }
  for (let file = walk.shift(); file !== undefined; file = walk.shift()) {
    if (!lstatSync(join(root, file)).isFile() || lstatSync(join(root, file)).isSymbolicLink()) continue;
    for (const spec of runtimeSpecifiers(readFileSync(join(root, file), "utf8"))) {
      const base = normalize(join(dirname(file), spec));
      const resolved = [base, `${base}.ts`, `${base}.tsx`, `${base}.js`, `${base}.mjs`, `${base}.cjs`].find((path) =>
        files.includes(path),
      );
      if (!resolved || reached.has(resolved)) continue;
      reached.add(resolved);
      walk.push(resolved);
      if (excluded(resolved) && !measuredByNode(resolved))
        throw new Error(`Coverage scope does not model runtime-reachable excluded module: ${resolved}`);
    }
  }
  const otherScopes = [...(policy.node ?? []), ...(policy.product ?? []), ...(policy.candidate?.patterns ?? [])];
  const declaredScopes = [...otherScopes, ...denoScope.patterns];
  for (const file of files) {
    if (excluded(file)) continue;
    if (inScope(file, declaredScopes)) continue;
    // Every source file is modeled by a declared scope or by the declared
    // exclusion list. An unmodeled source file is a scope failure, not a guess
    // about runtime code.
    if (/\.[cm]?[jt]sx?$/u.test(file)) throw new Error(`Coverage scope does not model source file: ${file}`);
    const fullPath = join(root, file);
    if (
      lstatSync(fullPath).isFile() &&
      ((lstatSync(fullPath).mode & 0o111) !== 0 ||
        readFileSync(fullPath, "utf8").startsWith("#!") ||
        (!extname(file) && ![".gitignore", ".npmrc", "CODEOWNERS", "LICENSE", "NOTICE"].includes(file)))
    )
      throw new Error(`Coverage scope does not model repository runtime code: ${file}`);
  }
  const modeled = files.filter(
    (file) => !excluded(file) && (denoScope.members.includes(file) || inScope(file, otherScopes)),
  );
  const sources = [...denoScope.members];
  // The process suites of this root are the measured surface.
  const tests = files.filter((file) => file.startsWith(`${denoScope.root}/tests/`) && file.endsWith(".test.ts"));
  if (!sources.length || !tests.length) throw new Error("Coverage requires source inventory and process tests");
  for (const file of sources) {
    // A source map reference replaces the inventoried bytes with a smaller
    // program. Only a real directive is refused: the comment form, not a bare
    // mention of the token inside a string or a regular expression.
    if (/(?:\/\/[#@]?|\/\*[#@]?)\s*sourceMappingURL\s*=/u.test(readFileSync(join(root, file), "utf8")))
      throw new Error(`Coverage source maps require reviewed input modeling: ${file}`);
    // The pinned converters also honor raw start/stop text and c8's `|8` spelling.
    if (
      /\/[/*]\*?\s*(?:(?:[c|v]8|istanbul)\s+ignore\b|node:coverage\s+(?:ignore|disable|enable)\b)|(?:[cv]8|istanbul|node:coverage)\s+ignore\s+(?:start|stop)\b/u.test(
        readFileSync(join(root, file), "utf8"),
      )
    )
      throw new Error(`Coverage suppression is forbidden: ${file}`);
  }
  const parent = join(root, ".superman-ci");
  if (existsSync(parent) && lstatSync(parent).isSymbolicLink()) throw new Error("Coverage output cannot be an alias");
  mkdirSync(parent, { recursive: true });
  const directory = mkdtempSync(join(parent, "coverage-deno-"));
  const raw = join(directory, "v8");
  mkdirSync(raw);
  const safeOutput = () => {
    for (const path of [parent, directory, raw, join(directory, "deno")]) {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat && (!stat.isDirectory() || stat.isSymbolicLink() || realpathSync(path) !== path))
        throw new Error("Coverage output cannot be an alias");
    }
    for (const scope of [directory, join(directory, "deno")]) {
      for (const name of ["coverage-final.json", "coverage-summary.json", "lcov.info", "coverage-receipt.json"]) {
        const stat = lstatSync(join(scope, name), { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1))
          throw new Error("Coverage output cannot be an alias");
      }
    }
  };
  const sourcePaths = sources.map((file) => join(root, file));
  const denoDir = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-emit-")));
  // The Node runtime is the bounded tool host for the process suites.
  // The test files run in parallel at the declared concurrency, the same
  // reviewed value the Node collector applies. The value is policy, never an
  // environment switch, and the receipt names it.
  const testConcurrency = policy.testConcurrency ?? 1;
  try {
    const emitEnv: Record<string, string | undefined> = {
      ...env,
      DENO_DIR: denoDir,
      DENO_NO_UPDATE_CHECK: "1",
      DENO_NO_PACKAGE_JSON: "1",
    };
    delete emitEnv.DENO_COVERAGE_DIR;
    delete emitEnv.NODE_OPTIONS;
    delete emitEnv.NODE_TEST_CONTEXT;
    delete emitEnv.NODE_V8_COVERAGE;
    // Populate the isolated SWC emit cache for every inventoried source (loaded
    // and unloaded) using the exact pinned Deno runtime before tests run.
    const emitted = await runOwned(
      Deno.execPath(),
      ["cache", "--no-config", "--no-lock", "--no-npm", "--no-remote", ...sourcePaths],
      {
        cwd: root,
        env: emitEnv,
        encoding: "utf8",
        shell: false,
        timeout: 10 * 60_000,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    Deno.stdout.writeSync(new TextEncoder().encode(emitted.stdout));
    Deno.stderr.writeSync(new TextEncoder().encode(emitted.stderr));
    if (emitted.error || emitted.signal || emitted.status !== 0) throw new Error("Coverage Deno emit failed");
    const childEnv: Record<string, string | undefined> = {
      ...env,
      DENO_COVERAGE_DIR: raw,
      DENO_DIR: denoDir,
      DENO_NO_UPDATE_CHECK: "1",
      DENO_NO_PACKAGE_JSON: "1",
    };
    delete childEnv.NODE_OPTIONS;
    delete childEnv.NODE_TEST_CONTEXT;
    delete childEnv.NODE_V8_COVERAGE;
    const result = await runOwned(
      "node",
      ["--test", `--test-concurrency=${testConcurrency}`, "--test-reporter=tap", ...tests],
      {
        cwd: root,
        env: childEnv,
        encoding: "utf8",
        shell: false,
        timeout: 20 * 60_000,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    Deno.stdout.writeSync(new TextEncoder().encode(result.stdout));
    Deno.stderr.writeSync(new TextEncoder().encode(result.stderr));
    if (result.error || result.signal || result.status !== 0) throw new Error("Coverage process tests failed");
    if (fingerprint() !== before) throw new Error("Coverage inputs changed; caller changes were preserved");
    safeOutput();
    // The conversion host is the bounded measured conversion step.
    const converted = await runOwned(
      "node",
      [
        "--input-type=module",
        "--eval",
        CONVERSION_HOST,
        JSON.stringify([
          raw,
          sourcePaths,
          join(directory, "deno"),
          root,
          files,
          modeled,
          policy.exclude ?? [],
          denoDir,
        ]),
      ],
      {
        cwd: root,
        env: { ...childEnv, DENO_COVERAGE_DIR: undefined },
        encoding: "utf8",
        shell: false,
        timeout: 10 * 60_000,
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    Deno.stdout.writeSync(new TextEncoder().encode(converted.stdout));
    Deno.stderr.writeSync(new TextEncoder().encode(converted.stderr));
    if (converted.error || converted.signal || converted.status !== 0)
      throw new Error("Coverage conversion host failed");
    if (fingerprint() !== before) throw new Error("Coverage inputs changed; caller changes were preserved");
    safeOutput();
  } finally {
    rmSync(denoDir, { recursive: true, force: true });
  }
  const scope = join(directory, "deno");
  const summary = JSON.parse(readFileSync(join(scope, "coverage-summary.json"), "utf8"));
  const total = summary.total;
  for (const name of METRICS) {
    const counts = total[name];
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
  const inventories: Record<string, { files: number; total: Record<string, unknown> }> = {
    deno: { files: Object.keys(JSON.parse(readFileSync(join(scope, "coverage-final.json"), "utf8"))).length, total },
  };
  // The Deno root is a parallel, non-admitting successor: the Node runtime
  // stays the required evaluator until the merge-bound transition. Its floor
  // is therefore carried as an obligation, and it binds at that transition.
  const carried: Array<{ inventory: string; metrics: Record<string, string>; binds: string }> = [];
  const shortfalls = METRICS.filter((metric) => {
    const counts = inventories.deno.total[metric] as { covered: number; total: number };
    return counts.covered * 100 < policy.minimum[metric] * counts.total;
  });
  if (shortfalls.length)
    carried.push({
      inventory: "deno",
      metrics: Object.fromEntries(
        shortfalls.map((metric) => {
          const counts = inventories.deno.total[metric] as { covered: number; total: number };
          return [metric, `${counts.covered}/${counts.total}`];
        }),
      ),
      binds: "the merge-bound cutover, when the Deno root becomes the required evaluator",
    });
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
        evaluatedSha: revision(),
        // The runtime names its architecture the way Deno does; the Node original
        // spells the same architectures the way Node does.
        platform: `${Deno.build.os}-${
          Deno.build.arch === "aarch64" ? "arm64" : Deno.build.arch === "x86_64" ? "x64" : Deno.build.arch
        }`,
        minimum: policy.minimum,
        target: policy.target,
        testConcurrency,
        inputsHash: before,
        sources: [...sources].sort(),
        // The collector that produced this receipt, by file and digest: the
        // gate binds a receipt to the collector revision that wrote it, and
        // refuses a receipt it cannot attribute.
        collector: { file: collectorFile, sha256: collectorSha256 },
        tools: {
          node: `v${nodeVersion}`,
          c8: actual,
          vitest: "5.0.5",
          coverageV8: "5.0.5",
          conversion: "ast-v8-to-istanbul (locked, Node conversion host)",
        },
        inventories,
        // The Node receipt carries the attribution of a separately hosted
        // candidate measurement. This collector measures the Deno inventory in
        // its own run, so there is no separately hosted inventory to attribute.
        candidateMeasurement: null,
        // The same holds for the Deno measurement the Node receipt carries:
        // this receipt is that measurement, so there is nothing separately
        // hosted to attribute.
        denoMeasurement: null,
        total,
        carriedObligations: carried,
        // The verdict is the truth about this measurement, in the Node
        // original's shape: the floor is missed, the verdict is a failure.
        // The Deno surface's floor is a carried obligation — row 8's Node
        // gate carries it, and it binds at the merge-bound cutover — so the
        // gate does not fail on it. The receipt, the message and this run's
        // exit status all report it, and none of them claims a pass the
        // measurement did not achieve.
        verdict: shortfalls.length ? "fail" : "pass",
      },
      null,
      2,
    )}\n`,
  );
  console.log(`Coverage reports: ${directory}`);
  for (const obligation of carried)
    console.log(
      `Coverage carried obligation (${obligation.inventory}): ${Object.entries(obligation.metrics)
        .map(([metric, counts]) => `${metric} ${counts}`)
        .join(", ")}; binds at ${obligation.binds}`,
    );
  if (shortfalls.length) {
    console.log(
      `Coverage below 90%: ${shortfalls
        .map((metric) => {
          const counts = inventories.deno.total[metric] as { covered: number; total: number; pct?: string };
          return `${metric} ${counts.pct ?? "0"}% (deno)`;
        })
        .join(", ")}`,
    );
    // The exit status is the same truth the receipt and the message tell: a
    // floor shortfall ends the run non-zero. The receipt is already written
    // and complete, so the red run still leaves a receipt the gate can bind:
    // the gate binds the receipt and never this exit status.
    Deno.exitCode = 1;
  } else console.log("Coverage: pass (minimum 90% in every metric; target 100%)");
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  Deno.exitCode = 1;
}
