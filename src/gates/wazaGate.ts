import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { configPairPendingMessage, pendingConfigPairTemp } from "../configPair.ts";
import { canonicalJson, sortedRecord } from "../core/canonicalJson.ts";
import { inspectNestedDirectory, inspectOptionalRegularFile, walkRegularFiles } from "../core/fsSafe.ts";
import { sha256Hex } from "../core/hash.ts";
import { asObject, nonEmptyText } from "../core/json.ts";
import type { ExecHost } from "../exec.ts";
import { parseWazaCliVersion, resolveWazaConfigPath, stripWazaAnsi, type WazaGateConfig } from "../policy/waza.ts";
import type { ReceiptResultInput } from "../receipt.ts";
import { runTool, type ToolRunOptions } from "../runTool.ts";
import { extractFrontmatter, parseYaml } from "../wiki/yaml.ts";
import { parseStrictJsonObject } from "./effectiveConfig.ts";
import { assertToolAssetAllowed } from "./toolAssets.ts";

export type WazaGateOptions = {
  root: string;
  scanRoot: string;
  leg: string;
  policyTools: Record<string, string>;
  wazaConfig?: WazaGateConfig;
  host?: ExecHost;
  env: Record<string, string | undefined>;
  timeoutMs?: number;
};

type WazaSkillIdentity = {
  name: string;
  dir: string;
  sha256: string;
  files: Record<string, string>;
};

type WazaEvalIdentity = {
  skill: string;
  entry: string;
  sha256: string;
  files: Record<string, string>;
};

type SafeRootFileResult = { state: "missing" } | { state: "file"; path: string } | { state: "invalid"; issue: string };

const WAZA_TIMEOUT_MS = 120_000;
const WAZA_MAX_BYTES = 16_777_216;

function isSafeSegment(segment: string): boolean {
  return segment !== "." && segment !== ".." && /^[A-Za-z0-9._-]+$/u.test(segment);
}

function isSafeRelativePath(value: string): boolean {
  return value.split("/").every(isSafeSegment);
}

function inspectSafeRootRegularFile(canonicalRoot: string, relPath: string): SafeRootFileResult {
  const segments = relPath.split("/");
  const parentState = inspectNestedDirectory(canonicalRoot, segments.slice(0, -1));
  if (parentState.state !== "directory") return parentState;
  const fullPath = join(canonicalRoot, relPath);
  const fileState = inspectOptionalRegularFile(fullPath, relPath);
  return fileState.state === "file" ? { state: "file", path: fullPath } : fileState;
}

export function readWazaStagePolicyInputs(scanRoot: string, wazaConfig?: WazaGateConfig): string[] {
  const configPath = resolveWazaConfigPath(wazaConfig);
  const inputs: string[] = [...(isSafeRelativePath(configPath) ? [configPath] : []), "superman.lock.json"];
  const dirs = new Set<string>(["skills", "evals"]);
  if (existsSync(scanRoot)) {
    const cfgFile = inspectSafeRootRegularFile(realpathSync(scanRoot), ".waza.yaml");
    if (cfgFile.state === "file") {
      const parsed = parseYaml(readFileSync(cfgFile.path, "utf8")) as { value?: unknown };
      const pathsObj = asObject(asObject(parsed.value)?.paths);
      const customSkills = nonEmptyText(pathsObj?.skills);
      const customEvals = nonEmptyText(pathsObj?.evals);
      if (customSkills && isSafeRelativePath(customSkills)) dirs.add(customSkills);
      if (customEvals && isSafeRelativePath(customEvals)) dirs.add(customEvals);
    }
  }
  return [...inputs, ...dirs];
}

function failWaza(
  kind: NonNullable<ReceiptResultInput["kind"]>,
  reason: string,
  toolVersion?: string,
): ReceiptResultInput {
  return { gate: "G15", status: "fail", kind, reason, ...(toolVersion ? { toolVersion } : {}) };
}

function wazaAssetLegs(leg: string): string[] {
  return leg === "macos-arm64" || leg === "darwin-arm64" ? ["darwin-arm64", "macos-arm64"] : [leg];
}

function resolveWazaExecutable(root: string, rawWazaBin: string | undefined): string {
  const configured = nonEmptyText(rawWazaBin);
  if (!configured) return "waza";
  return configured.includes("/") || configured.includes("\\") ? resolve(root, configured) : configured;
}

const OFFLINE_WAZA_ENV = {
  NO_COLOR: "1",
  SUPERMAN_WAZA_EXECUTION_MODE: "offline",
} as const;

function offlineWazaToolOptions(options: WazaGateOptions): ToolRunOptions {
  return {
    host: options.host,
    env: options.env,
    sanitized: true,
    set: OFFLINE_WAZA_ENV,
    timeoutMs: options.timeoutMs,
  };
}

function parseRepoWazaField(
  parsed: Record<string, unknown>,
  toolVersion: string,
): { ok: true; wazaConfig?: WazaGateConfig } | { ok: false; result: ReceiptResultInput } {
  const gatesObj = asObject(parsed.gates);
  if (gatesObj?.waza === undefined) return { ok: true };
  const rawWaza = asObject(gatesObj.waza);
  if (
    !rawWaza ||
    typeof rawWaza.enabled !== "boolean" ||
    (rawWaza.config !== undefined && typeof rawWaza.config !== "string")
  ) {
    return {
      ok: false,
      result: failWaza("policy-refusal", "G15: invalid gates.waza in superman.config.json", toolVersion),
    };
  }
  return {
    ok: true,
    wazaConfig: {
      enabled: rawWaza.enabled,
      config: rawWaza.config,
    },
  };
}

function readScanRootRepoConfig(
  canonicalScanRoot: string,
  toolVersion: string,
): { ok: true; wazaConfig?: WazaGateConfig; overlaySkills?: string[] } | { ok: false; result: ReceiptResultInput } {
  const cfgFile = inspectSafeRootRegularFile(canonicalScanRoot, "superman.config.json");
  if (cfgFile.state === "invalid") {
    return { ok: false, result: failWaza("policy-refusal", `G15: ${cfgFile.issue}`, toolVersion) };
  }
  if (cfgFile.state === "missing") return { ok: true };
  const parsed = parseStrictJsonObject(readFileSync(cfgFile.path, "utf8"));
  if (!parsed) {
    return { ok: false, result: failWaza("policy-refusal", "G15: malformed superman.config.json", toolVersion) };
  }
  const wazaField = parseRepoWazaField(parsed, toolVersion);
  if (!wazaField.ok) return wazaField;
  const skillsObj = asObject(parsed.skills);
  if (parsed.skills !== undefined && !skillsObj) {
    return {
      ok: false,
      result: failWaza("policy-refusal", "G15: invalid skills in superman.config.json", toolVersion),
    };
  }
  if (skillsObj?.overlay === undefined) return { ok: true, wazaConfig: wazaField.wazaConfig };
  const rawOverlay = skillsObj.overlay;
  if (!Array.isArray(rawOverlay) || !rawOverlay.every((item): item is string => typeof item === "string")) {
    return {
      ok: false,
      result: failWaza("policy-refusal", "G15: invalid skills.overlay in superman.config.json", toolVersion),
    };
  }
  return { ok: true, wazaConfig: wazaField.wazaConfig, overlaySkills: rawOverlay };
}

function readToolAssetsWazaPin(
  canonicalScanRoot: string,
  leg: string,
  env: Record<string, string | undefined>,
): { ok: true; version: string } | { ok: false; result: ReceiptResultInput } {
  const assetsFile = inspectSafeRootRegularFile(canonicalScanRoot, ".superman/ci/tool-assets.json");
  if (assetsFile.state === "invalid") {
    return { ok: false, result: failWaza("policy-refusal", `G15: ${assetsFile.issue}`) };
  }
  if (assetsFile.state === "missing") {
    return { ok: false, result: failWaza("policy-refusal", "G15: missing .superman/ci/tool-assets.json") };
  }
  const assetsDoc = parseStrictJsonObject(readFileSync(assetsFile.path, "utf8"));
  if (!assetsDoc) {
    return { ok: false, result: failWaza("policy-refusal", "G15: malformed .superman/ci/tool-assets.json") };
  }
  const wazaAssets = asObject(assetsDoc.waza);
  if (!wazaAssets) {
    return { ok: false, result: failWaza("policy-refusal", "G15: missing reviewed waza entry in tool-assets.json") };
  }
  const legKind = env.SUPERMAN_ALLOW_CANDIDATE_ASSETS === "1" ? "candidate" : "required";
  const matchedLeg = wazaAssetLegs(leg).find((candidate) => Object.hasOwn(wazaAssets, candidate)) ?? leg;
  const admission = assertToolAssetAllowed(assetsDoc, "waza", matchedLeg, { legKind });
  if (!admission.ok) return { ok: false, result: failWaza("policy-refusal", `G15: ${admission.reason}`) };
  return { ok: true, version: admission.version };
}

function readLockWazaPin(
  canonicalScanRoot: string,
): { ok: true; version: string } | { ok: false; result: ReceiptResultInput } {
  const lockFile = inspectSafeRootRegularFile(canonicalScanRoot, "superman.lock.json");
  if (lockFile.state === "invalid") {
    return { ok: false, result: failWaza("policy-refusal", `G15: ${lockFile.issue}`) };
  }
  if (lockFile.state === "missing") {
    return { ok: false, result: failWaza("policy-refusal", "G15: missing superman.lock.json") };
  }
  const lockDoc = parseStrictJsonObject(readFileSync(lockFile.path, "utf8"));
  if (!lockDoc) return { ok: false, result: failWaza("policy-refusal", "G15: malformed superman.lock.json") };
  const lockTools = asObject(lockDoc.tools);
  const lockPin = lockTools ? nonEmptyText(lockTools.waza) : undefined;
  if (!lockPin) {
    return {
      ok: false,
      result: failWaza("policy-refusal", "G15: missing reviewed waza tool pin in superman.lock.json"),
    };
  }
  return { ok: true, version: lockPin };
}

function resolvePinnedWazaVersion(
  canonicalScanRoot: string,
  options: Pick<WazaGateOptions, "leg" | "policyTools" | "env">,
): { ok: true; version: string } | { ok: false; result: ReceiptResultInput } {
  const bootstrapPin = nonEmptyText(options.policyTools.waza);
  if (!bootstrapPin) {
    return { ok: false, result: failWaza("policy-refusal", "G15: missing reviewed waza tool pin in bootstrap.json") };
  }
  const pins: [string, string][] = [["bootstrap.json", bootstrapPin]];

  const assetsRes = readToolAssetsWazaPin(canonicalScanRoot, options.leg, options.env);
  if (!assetsRes.ok) return assetsRes;
  pins.push(["tool-assets.json", assetsRes.version]);

  const lockRes = readLockWazaPin(canonicalScanRoot);
  if (!lockRes.ok) return lockRes;
  pins.push(["superman.lock.json", lockRes.version]);

  if (pins.some(([, ver]) => ver !== bootstrapPin)) {
    const detail = pins.map(([src, ver]) => `${src}=${ver}`).join(", ");
    return { ok: false, result: failWaza("policy-refusal", `G15: waza tool pin mismatch across policy (${detail})`) };
  }
  return { ok: true, version: bootstrapPin };
}

function collectTokenBudgetNumbers(value: unknown, numbers: number[]): boolean {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return false;
    numbers.push(value);
    return true;
  }
  if (Array.isArray(value)) {
    return value.every((item) => collectTokenBudgetNumbers(item, numbers));
  }
  const obj = asObject(value);
  if (!obj) return true;
  return Object.values(obj).every((child) => collectTokenBudgetNumbers(child, numbers));
}

function parseWorkspacePaths(
  doc: Record<string, unknown>,
  configRelPath: string,
  toolVersion: string,
): { ok: true; skillsDir: string; evalsDir: string } | { ok: false; result: ReceiptResultInput } {
  const pathsObj = asObject(doc.paths);
  if (doc.paths !== undefined && !pathsObj) {
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: ${configRelPath} declares invalid paths`, toolVersion),
    };
  }
  const skillsDir = pathsObj?.skills === undefined ? "skills" : nonEmptyText(pathsObj.skills);
  const evalsDir = pathsObj?.evals === undefined ? "evals" : nonEmptyText(pathsObj.evals);
  if (!skillsDir || !isSafeRelativePath(skillsDir) || !evalsDir || !isSafeRelativePath(evalsDir)) {
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: ${configRelPath} declares invalid paths`, toolVersion),
    };
  }
  return { ok: true, skillsDir, evalsDir };
}

function loadWazaWorkspaceConfig(
  canonicalScanRoot: string,
  configRelPath: string,
  toolVersion: string,
): { ok: true; sha256: string; skillsDir: string; evalsDir: string } | { ok: false; result: ReceiptResultInput } {
  if (!isSafeRelativePath(configRelPath)) {
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: unsafe Waza config path ${configRelPath}`, toolVersion),
    };
  }
  if (configRelPath !== ".waza.yaml") {
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: Waza config path must be .waza.yaml, got ${configRelPath}`, toolVersion),
    };
  }
  const located = inspectSafeRootRegularFile(canonicalScanRoot, configRelPath);
  if (located.state !== "file") {
    const reason = located.state === "invalid" ? `G15: ${located.issue}` : `G15: missing Waza config ${configRelPath}`;
    return { ok: false, result: failWaza("policy-refusal", reason, toolVersion) };
  }
  const bytes = readFileSync(located.path);
  const parsed = parseYaml(bytes.toString("utf8"));
  const doc = parsed.ok ? asObject(parsed.value) : undefined;
  if (!doc) {
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: malformed Waza config ${configRelPath}`, toolVersion),
    };
  }
  const tokensObj = asObject(doc.tokens);
  const budgets: number[] = [];
  if (!tokensObj || !collectTokenBudgetNumbers(tokensObj, budgets) || budgets.length === 0) {
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: ${configRelPath} declares no positive token budget`, toolVersion),
    };
  }
  const pathsRes = parseWorkspacePaths(doc, configRelPath, toolVersion);
  if (!pathsRes.ok) return pathsRes;
  return { ok: true, sha256: sha256Hex(bytes), skillsDir: pathsRes.skillsDir, evalsDir: pathsRes.evalsDir };
}

function hashWalkedDirectory(
  canonicalScanRoot: string,
  dirRelPath: string,
  label: string,
): { ok: true; files: Record<string, string>; sha256: string } | { ok: false; reason: string } {
  const walked = walkRegularFiles(join(canonicalScanRoot, dirRelPath), dirRelPath, label);
  if (walked.issues.length > 0) return { ok: false, reason: `G15: ${walked.issues[0]}` };
  const hashes: Record<string, string> = {};
  for (const rel of walked.files) {
    hashes[rel] = sha256Hex(readFileSync(join(canonicalScanRoot, rel)));
  }
  const sorted = sortedRecord(hashes);
  return { ok: true, files: sorted, sha256: sha256Hex(canonicalJson(sorted)) };
}

function validateSkillDocFrontmatter(skillDocText: string, expectedName: string): boolean {
  const extracted = extractFrontmatter(skillDocText);
  if (!("yaml" in extracted)) return false;
  const parsed = parseYaml(extracted.yaml);
  const fields = parsed.ok ? asObject(parsed.value) : undefined;
  return (
    fields !== undefined && nonEmptyText(fields.name) === expectedName && nonEmptyText(fields.description) !== undefined
  );
}

function listSkillDirectories(
  canonicalScanRoot: string,
  skillsDir: string,
): { ok: true; dirs: string[] } | { ok: false; reason: string } {
  const rootState = inspectNestedDirectory(canonicalScanRoot, skillsDir.split("/"));
  if (rootState.state !== "directory") {
    return {
      ok: false,
      reason:
        rootState.state === "invalid"
          ? `G15: ${rootState.issue}`
          : `G15: overlay skills directory ${skillsDir} is missing`,
    };
  }
  const dirs: string[] = [];
  for (const entry of readdirSync(join(canonicalScanRoot, skillsDir), { withFileTypes: true })) {
    if (entry.isSymbolicLink()) {
      return { ok: false, reason: `G15: symlink is not allowed in ${skillsDir}/${entry.name}` };
    }
    if (!entry.isDirectory()) {
      return { ok: false, reason: `G15: unexpected non-directory in ${skillsDir}/${entry.name}` };
    }
    if (!isSafeSegment(entry.name)) {
      return { ok: false, reason: `G15: unsafe skill directory name ${entry.name}` };
    }
    dirs.push(entry.name);
  }
  return { ok: true, dirs };
}

function resolveOverlaySkillNames(
  canonicalScanRoot: string,
  skillsDir: string,
  configuredOverlay: readonly string[] | undefined,
): { ok: true; names: string[] } | { ok: false; reason: string } {
  if (configuredOverlay !== undefined) {
    if (configuredOverlay.length === 0) {
      return { ok: false, reason: "G15: configured overlay skill set is empty" };
    }
    const unsafeName = configuredOverlay.find((name) => !isSafeSegment(name));
    if (unsafeName !== undefined) {
      return { ok: false, reason: `G15: unsafe overlay skill name ${unsafeName}` };
    }
  }
  const listed = listSkillDirectories(canonicalScanRoot, skillsDir);
  if (!listed.ok) return listed;
  let rawNames: string[];
  if (configuredOverlay !== undefined) {
    const allowed = new Set(configuredOverlay);
    const undeclared = listed.dirs.find((found) => !allowed.has(found));
    if (undeclared) return { ok: false, reason: `G15: undeclared skill directory ${skillsDir}/${undeclared}` };
    rawNames = [...allowed];
  } else {
    if (listed.dirs.length === 0) return { ok: false, reason: "G15: overlay skill set is empty" };
    rawNames = listed.dirs;
  }
  return { ok: true, names: rawNames.sort() };
}

function collectSingleOverlaySkill(
  canonicalScanRoot: string,
  skillsDir: string,
  name: string,
  toolVersion: string,
): { ok: true; skill: WazaSkillIdentity } | { ok: false; result: ReceiptResultInput } {
  const dirRel = `${skillsDir}/${name}`;
  if (inspectNestedDirectory(canonicalScanRoot, dirRel.split("/")).state !== "directory") {
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: missing overlay skill directory ${dirRel}`, toolVersion),
    };
  }
  const docRel = `${dirRel}/SKILL.md`;
  const docFile = inspectSafeRootRegularFile(canonicalScanRoot, docRel);
  if (docFile.state !== "file") {
    const reason = docFile.state === "invalid" ? `G15: ${docFile.issue}` : `G15: missing ${docRel}`;
    return { ok: false, result: failWaza("policy-refusal", reason, toolVersion) };
  }
  if (!validateSkillDocFrontmatter(readFileSync(docFile.path, "utf8"), name)) {
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: skill ${name} has non-compliant SKILL.md frontmatter`, toolVersion),
    };
  }
  const hashed = hashWalkedDirectory(canonicalScanRoot, dirRel, "overlay skill tree");
  if (!hashed.ok) return { ok: false, result: failWaza("policy-refusal", hashed.reason, toolVersion) };
  return { ok: true, skill: { name, dir: dirRel, sha256: hashed.sha256, files: hashed.files } };
}

function collectOverlaySkills(
  canonicalScanRoot: string,
  skillsDir: string,
  configuredOverlay: readonly string[] | undefined,
  toolVersion: string,
): { ok: true; skills: WazaSkillIdentity[] } | { ok: false; result: ReceiptResultInput } {
  const namesRes = resolveOverlaySkillNames(canonicalScanRoot, skillsDir, configuredOverlay);
  if (!namesRes.ok) return { ok: false, result: failWaza("policy-refusal", namesRes.reason, toolVersion) };
  const skills: WazaSkillIdentity[] = [];
  for (const name of namesRes.names) {
    const single = collectSingleOverlaySkill(canonicalScanRoot, skillsDir, name, toolVersion);
    if (!single.ok) return single;
    skills.push(single.skill);
  }
  return { ok: true, skills };
}

function validateEvalTaskEntry(
  canonicalScanRoot: string,
  suiteDir: string,
  skillName: string,
  rawItem: unknown,
): string | undefined {
  const task = asObject(rawItem);
  if (!task || !(nonEmptyText(task.id) ?? nonEmptyText(task.name))) {
    return `G15: evaluation fixture for skill ${skillName} contains an invalid task entry`;
  }
  if (task.path === undefined) return undefined;
  const taskRel = nonEmptyText(task.path);
  if (!taskRel || !isSafeRelativePath(taskRel)) {
    return `G15: evaluation fixture for skill ${skillName} has invalid task path ${String(task.path)}`;
  }
  const taskFullRel = `${suiteDir}/${taskRel}`;
  const taskFile = inspectSafeRootRegularFile(canonicalScanRoot, taskFullRel);
  if (taskFile.state !== "file") {
    return taskFile.state === "invalid"
      ? `G15: ${taskFile.issue}`
      : `G15: missing evaluation task fixture ${taskFullRel} for skill ${skillName}`;
  }
  return undefined;
}

function validateEvalSuiteYaml(
  canonicalScanRoot: string,
  suiteDir: string,
  entryPath: string,
  skillName: string,
): string | undefined {
  const parsed = parseYaml(readFileSync(entryPath, "utf8"));
  const doc = parsed.ok ? asObject(parsed.value) : undefined;
  if (!doc || !Array.isArray(doc.tasks) || doc.tasks.length === 0) {
    return `G15: evaluation fixture for skill ${skillName} must declare a non-empty tasks array`;
  }
  for (const item of doc.tasks) {
    const err = validateEvalTaskEntry(canonicalScanRoot, suiteDir, skillName, item);
    if (err) return err;
  }
  return undefined;
}

function findEvalSuiteCandidates(
  canonicalScanRoot: string,
  dirs: { skillsDir: string; evalsDir: string },
  skill: string,
): { ok: true; matched: { suiteDir: string; entryRel: string; entryPath: string }[] } | { ok: false; reason: string } {
  const candidates: [string, string][] = [
    [`${dirs.evalsDir}/${skill}`, `${dirs.evalsDir}/${skill}/eval.yaml`],
    [`${dirs.skillsDir}/${skill}/eval`, `${dirs.skillsDir}/${skill}/eval/eval.yaml`],
    [`${dirs.skillsDir}/${skill}/evals`, `${dirs.skillsDir}/${skill}/evals/eval.yaml`],
  ];
  const matched: { suiteDir: string; entryRel: string; entryPath: string }[] = [];
  for (const [suiteDir, entryRel] of candidates) {
    const entryFile = inspectSafeRootRegularFile(canonicalScanRoot, entryRel);
    if (entryFile.state === "invalid") return { ok: false, reason: `G15: ${entryFile.issue}` };
    if (entryFile.state === "file") matched.push({ suiteDir, entryRel, entryPath: entryFile.path });
  }
  return { ok: true, matched };
}

function collectSingleEvalSuite(
  canonicalScanRoot: string,
  dirs: { skillsDir: string; evalsDir: string },
  skill: string,
  toolVersion: string,
): { ok: true; evalSuite: WazaEvalIdentity } | { ok: false; result: ReceiptResultInput } {
  const found = findEvalSuiteCandidates(canonicalScanRoot, dirs, skill);
  if (!found.ok) return { ok: false, result: failWaza("policy-refusal", found.reason, toolVersion) };
  if (found.matched.length === 0) {
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: missing evaluation fixture for overlay skill ${skill}`, toolVersion),
    };
  }
  if (found.matched.length > 1) {
    return {
      ok: false,
      result: failWaza(
        "policy-refusal",
        `G15: ambiguous duplicate evaluation fixtures for overlay skill ${skill}`,
        toolVersion,
      ),
    };
  }
  const chosen = found.matched[0];
  const yamlErr = validateEvalSuiteYaml(canonicalScanRoot, chosen.suiteDir, chosen.entryPath, skill);
  if (yamlErr) return { ok: false, result: failWaza("policy-refusal", yamlErr, toolVersion) };
  const hashed = hashWalkedDirectory(canonicalScanRoot, chosen.suiteDir, "evaluation fixture tree");
  if (!hashed.ok) return { ok: false, result: failWaza("policy-refusal", hashed.reason, toolVersion) };
  return { ok: true, evalSuite: { skill, entry: chosen.entryRel, sha256: hashed.sha256, files: hashed.files } };
}

function collectEvalSuites(
  canonicalScanRoot: string,
  dirs: { skillsDir: string; evalsDir: string },
  skillNames: readonly string[],
  toolVersion: string,
): { ok: true; evals: WazaEvalIdentity[] } | { ok: false; result: ReceiptResultInput } {
  const evals: WazaEvalIdentity[] = [];
  for (const skill of skillNames) {
    const single = collectSingleEvalSuite(canonicalScanRoot, dirs, skill, toolVersion);
    if (!single.ok) return single;
    evals.push(single.evalSuite);
  }
  return { ok: true, evals };
}

function intAtLeast(value: unknown, min: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min;
}

type ParsedCheckSkillEntry = {
  name: string;
  ready: boolean;
  compliancePassed: boolean;
  evalFound: boolean;
  budgetPassed: boolean;
  tokens: number;
  limit: number;
};

function parseCheckSkillEntryShape(raw: unknown): ParsedCheckSkillEntry | undefined {
  const entry = asObject(raw);
  if (!entry) return undefined;
  const name = nonEmptyText(entry.name);
  const compliance = asObject(entry.compliance);
  const budget = asObject(entry.tokenBudget);
  const evalSuite = asObject(entry.evalSuite);
  if (
    !name ||
    typeof entry.ready !== "boolean" ||
    !compliance ||
    typeof compliance.passed !== "boolean" ||
    !budget ||
    typeof budget.passed !== "boolean" ||
    !intAtLeast(budget.tokens, 0) ||
    !intAtLeast(budget.limit, 1) ||
    !evalSuite ||
    typeof evalSuite.found !== "boolean"
  ) {
    return undefined;
  }
  return {
    name,
    ready: entry.ready,
    compliancePassed: compliance.passed,
    evalFound: evalSuite.found,
    budgetPassed: budget.passed,
    tokens: budget.tokens,
    limit: budget.limit,
  };
}

function inspectCheckSkillEntry(
  raw: unknown,
  toolVersion: string,
): { ok: true; name: string } | { ok: false; result: ReceiptResultInput } {
  const parsed = parseCheckSkillEntryShape(raw);
  if (!parsed) {
    return {
      ok: false,
      result: failWaza(
        "incomplete-report",
        "G15: waza check produced malformed or unsupported JSON output",
        toolVersion,
      ),
    };
  }
  if (!parsed.ready) {
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: skill ${parsed.name} is not readiness-compliant`, toolVersion),
    };
  }
  if (!parsed.compliancePassed) {
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: skill ${parsed.name} failed readiness compliance`, toolVersion),
    };
  }
  if (!parsed.evalFound) {
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: skill ${parsed.name} is missing an evaluation suite`, toolVersion),
    };
  }
  if (!parsed.budgetPassed || parsed.tokens > parsed.limit) {
    return {
      ok: false,
      result: failWaza(
        "policy-refusal",
        `G15: skill ${parsed.name} exceeded token budget (${parsed.tokens} > ${parsed.limit})`,
        toolVersion,
      ),
    };
  }
  return { ok: true, name: parsed.name };
}

function verifyWazaCheckReport(
  stdout: string,
  exitStatus: number | null,
  expectedSkills: readonly string[],
  toolVersion: string,
): ReceiptResultInput | undefined {
  const report = parseStrictJsonObject(stripWazaAnsi(stdout));
  if (!report || !Array.isArray(report.skills) || report.skills.length === 0) {
    return failWaza("incomplete-report", "G15: waza check produced malformed or unsupported JSON output", toolVersion);
  }
  const seen = new Set<string>();
  for (const item of report.skills) {
    const checked = inspectCheckSkillEntry(item, toolVersion);
    if (!checked.ok) return checked.result;
    if (seen.has(checked.name)) {
      return failWaza("incomplete-report", `G15: waza check reported duplicate skill ${checked.name}`, toolVersion);
    }
    seen.add(checked.name);
  }
  const missing = expectedSkills.filter((name) => !seen.has(name));
  if (missing.length > 0 || seen.size !== expectedSkills.length) {
    const detail =
      missing.length > 0 ? `omitted overlay skill(s): ${missing.join(", ")}` : "unexpected skill inventory";
    return failWaza("incomplete-report", `G15: waza check ${detail}`, toolVersion);
  }
  if (exitStatus !== 0) {
    return failWaza("failed-command", `G15: waza check exited ${String(exitStatus)}`, toolVersion);
  }
  return undefined;
}

function inspectTokensResultEntries(
  results: readonly unknown[],
  toolVersion: string,
): { ok: true; seenFiles: Set<string>; exceededFiles: string[] } | { ok: false; result: ReceiptResultInput } {
  const seenFiles = new Set<string>();
  const exceededFiles: string[] = [];
  for (const raw of results) {
    const item = asObject(raw);
    if (!item) {
      return {
        ok: false,
        result: failWaza("incomplete-report", "G15: waza tokens check contains malformed result entry", toolVersion),
      };
    }
    const file = nonEmptyText(item.file)?.replaceAll("\\", "/").replace(/^\.\//u, "");
    if (!file || !intAtLeast(item.tokens, 0) || !intAtLeast(item.limit, 1) || typeof item.exceeded !== "boolean") {
      return {
        ok: false,
        result: failWaza("incomplete-report", "G15: waza tokens check contains malformed result entry", toolVersion),
      };
    }
    if (seenFiles.has(file)) {
      return {
        ok: false,
        result: failWaza("incomplete-report", `G15: waza tokens check reported duplicate file ${file}`, toolVersion),
      };
    }
    seenFiles.add(file);
    if (item.exceeded || item.tokens > item.limit) {
      exceededFiles.push(`${file} (${item.tokens}/${item.limit})`);
    }
  }
  return { ok: true, seenFiles, exceededFiles };
}

function verifyWazaTokensReport(
  stdout: string,
  exitStatus: number | null,
  requiredDocs: readonly string[],
  toolVersion: string,
): { ok: true; checkedCount: number } | { ok: false; result: ReceiptResultInput } {
  const report = parseStrictJsonObject(stripWazaAnsi(stdout));
  if (
    !report ||
    !intAtLeast(report.totalFiles, 1) ||
    !intAtLeast(report.exceededCount, 0) ||
    !Array.isArray(report.results) ||
    report.results.length !== report.totalFiles
  ) {
    return {
      ok: false,
      result: failWaza(
        "incomplete-report",
        "G15: waza tokens check produced malformed or unsupported JSON output",
        toolVersion,
      ),
    };
  }
  const inspected = inspectTokensResultEntries(report.results, toolVersion);
  if (!inspected.ok) return inspected;
  if (report.exceededCount > 0 || inspected.exceededFiles.length > 0) {
    const detail =
      inspected.exceededFiles.length > 0 ? inspected.exceededFiles.join(", ") : `exceededCount=${report.exceededCount}`;
    return {
      ok: false,
      result: failWaza("policy-refusal", `G15: waza tokens check reported over-budget file(s): ${detail}`, toolVersion),
    };
  }
  const missingDocs = requiredDocs.filter((doc) => !inspected.seenFiles.has(doc));
  if (missingDocs.length > 0) {
    return {
      ok: false,
      result: failWaza(
        "incomplete-report",
        `G15: waza tokens check omitted overlay skill file(s): ${missingDocs.join(", ")}`,
        toolVersion,
      ),
    };
  }
  if (exitStatus !== 0) {
    return {
      ok: false,
      result: failWaza("failed-command", `G15: waza tokens check exited ${String(exitStatus)}`, toolVersion),
    };
  }
  return { ok: true, checkedCount: report.results.length };
}

async function probePinnedWazaBinary(
  scanRoot: string,
  wazaBin: string,
  toolOptions: ToolRunOptions,
  expectedVersion: string,
): Promise<ReceiptResultInput | undefined> {
  const verRun = await runTool(scanRoot, [wazaBin, "--version"], toolOptions, WAZA_TIMEOUT_MS);
  if (verRun.error?.code === "ENOENT") {
    return failWaza("missing-tool", `G15: waza binary is missing (${wazaBin})`);
  }
  if (verRun.error || verRun.status !== 0) {
    return failWaza("failed-command", "G15: waza --version failed");
  }
  const actualVersion = parseWazaCliVersion(verRun.stdout);
  if (!actualVersion) {
    return failWaza("incomplete-report", "G15: unsupported waza --version output");
  }
  if (actualVersion !== expectedVersion) {
    return failWaza("policy-refusal", `G15: waza pin mismatch: expected ${expectedVersion}, actual ${actualVersion}`);
  }
  return undefined;
}

async function runOfflineWazaCliChecks(
  scanRoot: string,
  execCtx: { wazaBin: string; toolOptions: ToolRunOptions; expectedVersion: string },
  targets: { skillsDir: string; skillNames: readonly string[] },
): Promise<{ ok: true; checkedCount: number } | { ok: false; result: ReceiptResultInput }> {
  const { wazaBin, toolOptions, expectedVersion } = execCtx;
  const checkRun = await runTool(
    scanRoot,
    [wazaBin, "check", "--format", "json"],
    toolOptions,
    WAZA_TIMEOUT_MS,
    WAZA_MAX_BYTES,
  );
  if (checkRun.error) {
    return {
      ok: false,
      result: failWaza("failed-command", `G15: waza check failed: ${checkRun.error.message}`, expectedVersion),
    };
  }
  const checkErr = verifyWazaCheckReport(checkRun.stdout, checkRun.status, targets.skillNames, expectedVersion);
  if (checkErr) return { ok: false, result: checkErr };

  const tokensRun = await runTool(
    scanRoot,
    [wazaBin, "tokens", "check", "--format", "json", "--strict"],
    toolOptions,
    WAZA_TIMEOUT_MS,
    WAZA_MAX_BYTES,
  );
  if (tokensRun.error) {
    return {
      ok: false,
      result: failWaza("failed-command", `G15: waza tokens check failed: ${tokensRun.error.message}`, expectedVersion),
    };
  }
  const requiredDocs = targets.skillNames.map((name) => `${targets.skillsDir}/${name}/SKILL.md`);
  return verifyWazaTokensReport(tokensRun.stdout, tokensRun.status, requiredDocs, expectedVersion);
}

type PreparedWazaWorkspace = {
  configRelPath: string;
  configSha256: string;
  skillsDir: string;
  skills: WazaSkillIdentity[];
  evals: WazaEvalIdentity[];
};

function prepareWazaWorkspaceInputs(
  canonicalScanRoot: string,
  fallbackWazaConfig: WazaGateConfig | undefined,
  expectedVersion: string,
): { ok: true; workspace: PreparedWazaWorkspace } | { ok: false; result: ReceiptResultInput } {
  const diskCfg = readScanRootRepoConfig(canonicalScanRoot, expectedVersion);
  if (!diskCfg.ok) return diskCfg;
  const configRelPath = resolveWazaConfigPath(diskCfg.wazaConfig ?? fallbackWazaConfig);
  const cfgRes = loadWazaWorkspaceConfig(canonicalScanRoot, configRelPath, expectedVersion);
  if (!cfgRes.ok) return cfgRes;

  const skillsRes = collectOverlaySkills(canonicalScanRoot, cfgRes.skillsDir, diskCfg.overlaySkills, expectedVersion);
  if (!skillsRes.ok) return skillsRes;
  const skillNames = skillsRes.skills.map((entry) => entry.name);

  const evalsRes = collectEvalSuites(
    canonicalScanRoot,
    { skillsDir: cfgRes.skillsDir, evalsDir: cfgRes.evalsDir },
    skillNames,
    expectedVersion,
  );
  if (!evalsRes.ok) return evalsRes;
  return {
    ok: true,
    workspace: {
      configRelPath,
      configSha256: cfgRes.sha256,
      skillsDir: cfgRes.skillsDir,
      skills: skillsRes.skills,
      evals: evalsRes.evals,
    },
  };
}

export async function runG15Waza(options: WazaGateOptions): Promise<ReceiptResultInput> {
  const canonicalScanRoot = realpathSync(options.scanRoot);
  const pending = pendingConfigPairTemp(canonicalScanRoot);
  if (pending) return failWaza("policy-refusal", `G15: ${configPairPendingMessage(pending)}`);
  const pinRes = resolvePinnedWazaVersion(canonicalScanRoot, options);
  if (!pinRes.ok) return pinRes.result;
  const expectedVersion = pinRes.version;

  const wazaBin = resolveWazaExecutable(options.root, options.env.WAZA_BIN);
  const toolOptions = offlineWazaToolOptions(options);
  const probeErr = await probePinnedWazaBinary(options.scanRoot, wazaBin, toolOptions, expectedVersion);
  if (probeErr) return probeErr;

  const prepared = prepareWazaWorkspaceInputs(canonicalScanRoot, options.wazaConfig, expectedVersion);
  if (!prepared.ok) return prepared.result;
  const { workspace } = prepared;
  const skillNames = workspace.skills.map((entry) => entry.name);

  const cliRes = await runOfflineWazaCliChecks(
    options.scanRoot,
    { wazaBin, toolOptions, expectedVersion },
    { skillsDir: workspace.skillsDir, skillNames },
  );
  if (!cliRes.ok) return cliRes.result;

  const canonicalRoot = realpathSync(options.root);
  return {
    gate: "G15",
    status: "pass",
    toolVersion: expectedVersion,
    metrics: {
      skills: workspace.skills.length,
      evalSuites: workspace.evals.length,
      tokenCheckedFiles: cliRes.checkedCount,
    },
    evidence: {
      wazaVersion: expectedVersion,
      evaluatedRoot: canonicalRoot,
      evaluatedRootMode: canonicalScanRoot === canonicalRoot ? "checkout" : "owned-snapshot",
      config: { path: workspace.configRelPath, sha256: workspace.configSha256 },
      skills: workspace.skills,
      evals: workspace.evals,
    },
  };
}
