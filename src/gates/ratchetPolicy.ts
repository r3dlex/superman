/**
 * Ratchet diff validator for G4 (`superman.ratchet.json`, spec §5.3).
 * Supports both the legacy scalar baseline shape (`mutationScore`, `jscpdPct`,
 * optional `qualityInputsHash`, `decision`) and the versioned per-profile shape
 * (`version`, `profiles: Record<string, ProfileRecord>`).
 *
 * Ticket PRs may only tighten existing comparable metrics (mutation up,
 * duplication down), refreshing measured counts, `inputsHash`, and compatible
 * run provenance atomically. Adding/deleting the file, profiles, metrics, or
 * changing scope/engine/semantics/dispositions requires a spec-kind PR.
 */
import { canonicalJson } from "../canonicalJson.ts";
import { asObject } from "../json.ts";
import {
  computeSourceDigest,
  type QualityProfileRecord,
  readQualityRecord,
  type VersionedQualityRecord,
} from "./qualityRecord.ts";

type RatchetPrKind = "ticket" | "spec" | "chore";

export type RatchetValidationOptions = {
  beforeText: string | undefined;
  afterText: string | undefined;
  prKind: RatchetPrKind;
};

export type RatchetValidationResult = {
  ok: boolean;
  errors: string[];
};

type JsonObject = Record<string, unknown>;

const SCORE_TOLERANCE = 0.01 + 1e-9;
const MUTABLE_PROFILE_KEYS = new Set(["mutationScore", "jscpdPct", "counts", "inputsHash", "run"]);
const METRIC_KEYS = ["mutationScore", "jscpdPct"] as const;
const NARROWED_LANES = new Set(["pr", "pull-request"]);
const NARROWED_SCOPES = new Set(["changed-hunks", "changed-lines", "pr"]);

function parseJsonObject(text: string): JsonObject | null {
  try {
    return asObject(JSON.parse(text)) ?? null;
  } catch {
    return null;
  }
}

function isPercentage(value: unknown): value is number {
  return Number.isFinite(value) && (value as number) >= 0 && (value as number) <= 100;
}

function isVersionedShape(doc: JsonObject): boolean {
  return Object.hasOwn(doc, "version") || Object.hasOwn(doc, "profiles");
}

function validateLegacyScalar(before: JsonObject, after: JsonObject): string[] {
  const errors: string[] = [];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (!Object.hasOwn(before, key) || !Object.hasOwn(after, key)) {
      errors.push(`Ratchet key "${key}" added or removed: needs a spec-kind PR`);
      continue;
    }
    const was = before[key];
    const now = after[key];
    if (key.startsWith("mutationScore")) {
      if (!isPercentage(was) || !isPercentage(now)) {
        errors.push(`Ratchet metric "${key}" must be a finite number between 0 and 100`);
      } else if (now < was) {
        errors.push(`${key} lowered ${was} -> ${now}; ticket PRs may only raise it`);
      }
    } else if (key.startsWith("jscpd")) {
      if (!isPercentage(was) || !isPercentage(now)) {
        errors.push(`Ratchet metric "${key}" must be a finite number between 0 and 100`);
      } else if (now > was) {
        errors.push(`${key} raised ${was} -> ${now}; ticket PRs may only lower it`);
      }
    } else if (key === "qualityInputsHash" || key === "decision") {
      if (canonicalJson(was) !== canonicalJson(now)) {
        errors.push(`Ratchet key "${key}" changed: needs a spec-kind PR`);
      }
    } else if (canonicalJson(was) !== canonicalJson(now)) {
      errors.push(`Unknown ratchet key "${key}" changed: needs a spec-kind PR`);
    }
  }
  return errors;
}

function validateImmutableProfileFields(name: string, before: JsonObject, after: JsonObject, errors: string[]): void {
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  for (const key of keys) {
    if (MUTABLE_PROFILE_KEYS.has(key)) continue;
    const samePresence = Object.hasOwn(before, key) === Object.hasOwn(after, key);
    if (!samePresence || canonicalJson(before[key]) !== canonicalJson(after[key])) {
      if (key === "dispositions") {
        errors.push(`Profile "${name}": disposition additions or changes need a spec-kind PR`);
      } else {
        errors.push(`Profile "${name}": changing "${key}" needs a spec-kind PR`);
      }
    }
  }
}

function validateProfileMetrics(
  name: string,
  before: JsonObject,
  after: JsonObject,
  errors: string[],
): { mutationTightened: boolean; jscpdTightened: boolean; afterMutation?: number } {
  let mutationTightened = false;
  let jscpdTightened = false;
  let afterMutation: number | undefined;
  for (const key of METRIC_KEYS) {
    const hasBefore = Object.hasOwn(before, key);
    const hasAfter = Object.hasOwn(after, key);
    if (hasBefore !== hasAfter) {
      errors.push(`Profile "${name}": metric "${key}" added or removed: needs a spec-kind PR`);
      continue;
    }
    if (!hasBefore) continue;
    const was = before[key];
    const now = after[key];
    if (!isPercentage(was) || !isPercentage(now)) {
      errors.push(`Profile "${name}": metric "${key}" must be a finite number between 0 and 100`);
      continue;
    }
    if (key === "mutationScore") {
      afterMutation = now;
      if (now < was) errors.push(`Profile "${name}": mutationScore lowered ${was} -> ${now}`);
      else if (now > was) mutationTightened = true;
    } else if (now > was) {
      errors.push(`Profile "${name}": jscpdPct raised ${was} -> ${now}`);
    } else if (now < was) {
      jscpdTightened = true;
    }
  }
  return { mutationTightened, jscpdTightened, afterMutation };
}

function validateCounts(
  name: string,
  before: JsonObject,
  after: JsonObject,
  mutationTightened: boolean,
  afterMutation: number | undefined,
  errors: string[],
): void {
  const counts = asObject(after.counts);
  if (!counts) {
    if (mutationTightened) errors.push(`Profile "${name}": tightening mutationScore requires measured counts`);
    return;
  }
  const killed = counts.killed;
  const total = counts.total;
  if (
    !Number.isInteger(killed) ||
    !Number.isInteger(total) ||
    (total as number) <= 0 ||
    (killed as number) < 0 ||
    (killed as number) > (total as number)
  ) {
    errors.push(`Profile "${name}": counts must contain valid integer killed/total values`);
    return;
  }
  if (afterMutation !== undefined) {
    const expected = ((killed as number) / (total as number)) * 100;
    if (!(Math.abs(expected - afterMutation) <= SCORE_TOLERANCE)) {
      errors.push(`Profile "${name}": counts (${killed}/${total}) do not match mutationScore ${afterMutation}`);
    }
  }
  if (mutationTightened && Object.hasOwn(before, "counts") && canonicalJson(before.counts) === canonicalJson(counts)) {
    errors.push(`Profile "${name}": tightening mutationScore requires refreshed counts`);
  }
}

function validateRunProvenance(name: string, before: JsonObject, after: JsonObject, errors: string[]): void {
  const afterRun = asObject(after.run);
  if (!afterRun) {
    errors.push(`Profile "${name}": tightening requires run provenance (sha, lane, scope)`);
    return;
  }
  const beforeRun = asObject(before.run);
  if (typeof afterRun.sha !== "string" || !/^[0-9a-f]{40}$/iu.test(afterRun.sha)) {
    errors.push(`Profile "${name}": run.sha must be a 40-character commit SHA`);
  } else if (beforeRun?.sha === afterRun.sha) {
    errors.push(`Profile "${name}": run.sha must refresh atomically with a tightening`);
  }
  if (typeof afterRun.lane !== "string" || !afterRun.lane.trim()) {
    errors.push(`Profile "${name}": run.lane must be a non-empty string`);
    return;
  }
  if (typeof afterRun.scope !== "string" || !afterRun.scope.trim()) {
    errors.push(`Profile "${name}": run.scope must be a non-empty string`);
    return;
  }
  const profileLane = (typeof before.lane === "string" ? before.lane : name).toLowerCase();
  const isBroadOrCorpus =
    profileLane === "broad" ||
    profileLane === "corpus" ||
    name.toLowerCase().includes("broad") ||
    name.toLowerCase().includes("corpus");
  const runLane = afterRun.lane.toLowerCase();
  const runScope = afterRun.scope.toLowerCase();
  const isNarrowed = NARROWED_LANES.has(runLane) || NARROWED_SCOPES.has(runScope);
  const laneMismatch = typeof before.lane === "string" && runLane !== before.lane.toLowerCase();
  const scopeMismatch = typeof beforeRun?.scope === "string" && afterRun.scope !== beforeRun.scope;
  if ((isBroadOrCorpus && isNarrowed) || laneMismatch || scopeMismatch) {
    errors.push(
      `Profile "${name}": run provenance (lane="${afterRun.lane}", scope="${afterRun.scope}") cannot tighten profile`,
    );
  }
}

function validateVersionedProfile(name: string, beforeVal: unknown, afterVal: unknown, errors: string[]): void {
  const before = asObject(beforeVal);
  const after = asObject(afterVal);
  if (!before || !after) {
    errors.push(`Profile "${name}" must be an object`);
    return;
  }
  validateImmutableProfileFields(name, before, after, errors);
  const { mutationTightened, jscpdTightened, afterMutation } = validateProfileMetrics(name, before, after, errors);
  const tightened = mutationTightened || jscpdTightened;
  if (!tightened) {
    for (const key of ["counts", "inputsHash", "run"] as const) {
      if (canonicalJson(before[key]) !== canonicalJson(after[key])) {
        errors.push(`Profile "${name}": evidence field "${key}" may only refresh atomically with a valid tightening`);
      }
    }
    return;
  }
  if (typeof after.inputsHash !== "string" || !after.inputsHash.trim() || after.inputsHash === before.inputsHash) {
    errors.push(`Profile "${name}": tightening requires a refreshed inputsHash`);
  }
  validateCounts(name, before, after, mutationTightened, afterMutation, errors);
  validateRunProvenance(name, before, after, errors);
}

function validateVersionedRatchet(before: JsonObject, after: JsonObject): string[] {
  const errors: string[] = [];
  const beforeVersion = before.version;
  const afterVersion = after.version;
  if (!Number.isInteger(beforeVersion) || (beforeVersion as number) < 1 || beforeVersion !== afterVersion) {
    errors.push("Ratchet version missing, invalid, or changed: needs a spec-kind PR");
  }
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key === "version" || key === "profiles") continue;
    if (
      Object.hasOwn(before, key) !== Object.hasOwn(after, key) ||
      canonicalJson(before[key]) !== canonicalJson(after[key])
    ) {
      errors.push(`Ratchet top-level key "${key}" changed: needs a spec-kind PR`);
    }
  }
  const beforeProfiles = asObject(before.profiles);
  const afterProfiles = asObject(after.profiles);
  if (!beforeProfiles || !afterProfiles) {
    errors.push("Ratchet profiles must be an object");
    return errors;
  }
  for (const name of Object.keys(afterProfiles)) {
    if (!Object.hasOwn(beforeProfiles, name)) {
      errors.push(`Ratchet profile "${name}" added: needs a spec-kind PR`);
    }
  }
  for (const name of Object.keys(beforeProfiles)) {
    if (!Object.hasOwn(afterProfiles, name)) {
      errors.push(`Ratchet profile "${name}" deleted: needs a spec-kind PR`);
    } else {
      validateVersionedProfile(name, beforeProfiles[name], afterProfiles[name], errors);
    }
  }
  return errors;
}

const M05_IMMUTABLE_KEYS = [
  "profile",
  "scope",
  "engine",
  "lane",
  "qualityInputsHash",
  "decision",
  "dispositions",
] as const;

function isM05Profile(value: unknown): boolean {
  const obj = asObject(value);
  return Boolean(obj && (Object.hasOwn(obj, "receiptRef") || Object.hasOwn(obj, "sourceDigest")));
}

function isM05VersionedDoc(doc: JsonObject): boolean {
  const profiles = asObject(doc.profiles);
  return profiles !== undefined && Object.values(profiles).some(isM05Profile);
}

function checkM05ImmutableAndFiles(
  name: string,
  before: QualityProfileRecord,
  after: QualityProfileRecord,
  errors: string[],
): void {
  for (const field of M05_IMMUTABLE_KEYS) {
    if (canonicalJson(before[field]) !== canonicalJson(after[field])) {
      errors.push(`Profile "${name}": changing "${field}" needs a spec-kind PR`);
    }
  }
  for (const file of Object.keys(before.files)) {
    if (!Object.hasOwn(after.files, file)) {
      errors.push(`Profile "${name}": ticket PRs may not drop bound file "${file}"`);
    }
  }
}

function evaluateM05Jscpd(
  name: string,
  beforePct: number | undefined,
  afterPct: number | undefined,
  errors: string[],
): boolean {
  if (beforePct === undefined && afterPct === undefined) return false;
  if (beforePct === undefined || afterPct === undefined) {
    errors.push(`Profile "${name}": metric "jscpdPct" added or removed: needs a spec-kind PR`);
    return false;
  }
  if (afterPct > beforePct) {
    errors.push(`Profile "${name}": jscpdPct raised ${beforePct} -> ${afterPct}`);
  }
  return afterPct < beforePct;
}

function checkM05Counts(name: string, counts: QualityProfileRecord["counts"], score: number, errors: string[]): void {
  if (counts.CompileError !== 0 || counts.RuntimeError !== 0 || counts.Ignored !== 0 || counts.Pending !== 0) {
    errors.push(
      `Profile "${name}": invalidating mutation counts (CompileError, RuntimeError, Ignored, Pending) must be 0`,
    );
  }
  const rawSum = counts.Killed + counts.Survived + counts.NoCoverage + counts.Timeout + (counts.Equivalent ?? 0);
  if (counts.totalMutants !== rawSum) {
    errors.push(`Profile "${name}": counts.totalMutants (${counts.totalMutants}) disagrees with raw sum (${rawSum})`);
  }
  const expected = (counts.Killed / counts.totalMutants) * 100;
  if (Math.abs(expected - score) > SCORE_TOLERANCE) {
    errors.push(
      `Profile "${name}": counts (${counts.Killed}/${counts.totalMutants}) do not match mutationScore ${score}`,
    );
  }
}

function checkM05Provenance(
  name: string,
  before: QualityProfileRecord,
  after: QualityProfileRecord,
  errors: string[],
): void {
  if (after.evaluatedSha === undefined || after.evaluatedSha === before.evaluatedSha) {
    errors.push(`Profile "${name}": evaluatedSha must refresh atomically with a tightening`);
  }
  if (after.sourceDigest !== computeSourceDigest(after.files)) {
    errors.push(`Profile "${name}": sourceDigest does not match canonical sorted file hashes`);
  }
  const ref = after.receiptRef;
  if (
    !ref.reportPresent ||
    ref.verdict !== "pass" ||
    ref.inputIntegrityStatus !== "pass" ||
    ref.gateStatus !== "pass"
  ) {
    errors.push(`Profile "${name}": tightening requires passing receiptRef provenance`);
  }
  checkM05Counts(name, after.counts, after.mutationScore, errors);
}

function validateM05ProfileTightening(
  name: string,
  before: QualityProfileRecord,
  after: QualityProfileRecord,
  errors: string[],
): void {
  if (name === "broad" || name.startsWith("broad:")) {
    if (canonicalJson(before) !== canonicalJson(after)) {
      errors.push(`Profile "${name}": ticket PRs may not modify broad profile; needs a spec-kind PR or broad audit`);
    }
    return;
  }
  checkM05ImmutableAndFiles(name, before, after, errors);
  if (before.counts.totalMutants <= 0) {
    errors.push(`Profile "${name}": base counts.totalMutants must be positive`);
    return;
  }
  if (after.counts.totalMutants <= 0) {
    errors.push(`Profile "${name}": counts.totalMutants must be positive`);
    return;
  }
  const afterRatio = after.counts.Killed * before.counts.totalMutants;
  const beforeRatio = before.counts.Killed * after.counts.totalMutants;
  if (afterRatio < beforeRatio) {
    errors.push(
      `Profile "${name}": mutationScore lowered ${before.counts.Killed}/${before.counts.totalMutants} -> ${after.counts.Killed}/${after.counts.totalMutants}`,
    );
  }
  const jscpdImproved = evaluateM05Jscpd(name, before.jscpdPct, after.jscpdPct, errors);
  const tightened = afterRatio > beforeRatio || jscpdImproved;
  if (!tightened) {
    if (canonicalJson(before) !== canonicalJson(after)) {
      errors.push(`Profile "${name}": evidence fields may only refresh atomically with a valid tightening`);
    }
    return;
  }
  checkM05Provenance(name, before, after, errors);
}

function validateSpecM05Doc(afterText: string): RatchetValidationResult {
  const res = readQualityRecord(afterText);
  if (!res.ok) return { ok: false, errors: [`Proposed ratchet invalid: ${res.errors.join("; ")}`] };
  const rec = res.record as VersionedQualityRecord;
  const errors: string[] = [];
  for (const [name, rawProfile] of Object.entries(rec.profiles)) {
    const profile = rawProfile as QualityProfileRecord;
    if (rec.decision === undefined && profile.decision === undefined) {
      errors.push(`Profile "${name}": spec-kind ratchet update requires a decision citation`);
    }
    if (profile.sourceDigest !== computeSourceDigest(profile.files)) {
      errors.push(`Profile "${name}": sourceDigest does not match canonical sorted file hashes`);
    }
  }
  return { ok: errors.length === 0, errors };
}

function validateM05VersionedRatchet(beforeText: string, afterText: string): string[] {
  const beforeRes = readQualityRecord(beforeText);
  const afterRes = readQualityRecord(afterText);
  if (!beforeRes.ok) return [`Base ratchet invalid: ${beforeRes.errors.join("; ")}`];
  if (!afterRes.ok) return [`Proposed ratchet invalid: ${afterRes.errors.join("; ")}`];
  const beforeRec = beforeRes.record as VersionedQualityRecord;
  const afterRec = afterRes.record as VersionedQualityRecord;
  const errors: string[] = [];
  if (beforeRec.decision !== afterRec.decision) {
    errors.push('Ratchet top-level key "decision" changed: needs a spec-kind PR');
  }
  for (const name of Object.keys(afterRec.profiles)) {
    if (!Object.hasOwn(beforeRec.profiles, name)) errors.push(`Ratchet profile "${name}" added: needs a spec-kind PR`);
  }
  for (const [name, rawBefore] of Object.entries(beforeRec.profiles)) {
    const b = rawBefore as QualityProfileRecord;
    const a = afterRec.profiles[name];
    if (!a) errors.push(`Ratchet profile "${name}" deleted: needs a spec-kind PR`);
    else validateM05ProfileTightening(name, b, a, errors);
  }
  return errors;
}

function validateSpecRatchetChange(afterText: string | undefined): RatchetValidationResult {
  if (afterText === undefined) return { ok: true, errors: [] };
  const afterSpec = parseJsonObject(afterText);
  if (afterSpec === null) return { ok: false, errors: ["Ratchet file is not a valid JSON object"] };
  return isM05VersionedDoc(afterSpec) ? validateSpecM05Doc(afterText) : { ok: true, errors: [] };
}

/** Validates a proposed `superman.ratchet.json` change under G4 and spec §5.3. */
export function validateRatchetChange(options: RatchetValidationOptions): RatchetValidationResult {
  if (options.prKind === "spec") return validateSpecRatchetChange(options.afterText);
  if (options.prKind === "chore") {
    return { ok: false, errors: ["Chore PRs may not modify superman.ratchet.json"] };
  }
  if (options.beforeText === undefined || options.afterText === undefined) {
    return { ok: false, errors: ["Creating or deleting superman.ratchet.json needs a spec-kind PR"] };
  }
  const before = parseJsonObject(options.beforeText);
  const after = parseJsonObject(options.afterText);
  if (before === null || after === null) {
    return { ok: false, errors: ["Ratchet file is not a valid JSON object"] };
  }
  const beforeVersioned = isVersionedShape(before);
  const afterVersioned = isVersionedShape(after);
  if (beforeVersioned !== afterVersioned) {
    return { ok: false, errors: ["Changing ratchet schema between legacy and versioned shapes needs a spec-kind PR"] };
  }
  if (beforeVersioned && (isM05VersionedDoc(before) || isM05VersionedDoc(after))) {
    const errors = validateM05VersionedRatchet(options.beforeText, options.afterText);
    return { ok: errors.length === 0, errors };
  }
  const errors = beforeVersioned ? validateVersionedRatchet(before, after) : validateLegacyScalar(before, after);
  return { ok: errors.length === 0, errors };
}
