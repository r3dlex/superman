import { OKF_VERSION, VAULT_CANDIDATES_DIR, WIKI_INDEX_PATH, WIKI_LOG_PATH } from "../vault.ts";
import { parseIsoTimestamp } from "./timestamp.ts";
import type { WikiFailure, WikiWarning, YamlValue } from "./types.ts";

export type WikiPageKind = "root-index" | "nested-index" | "active-log" | "candidate" | "concept";

export function classifyWikiMarkdown(filePath: string): WikiPageKind {
  if (filePath === WIKI_INDEX_PATH) return "root-index";
  if (filePath === WIKI_LOG_PATH) return "active-log";
  if (filePath.startsWith(`${VAULT_CANDIDATES_DIR}/`)) return "candidate";
  if (filePath.startsWith("wiki/") && filePath.endsWith("/index.md")) return "nested-index";
  return "concept";
}

function isYamlRecord(value: YamlValue | undefined): value is Record<string, YamlValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: YamlValue | undefined): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

type ValidationSink = {
  file: string;
  nowMs: number;
  nowIso: string;
  failures: WikiFailure[];
  warnings: WikiWarning[];
};

function failShape(sink: ValidationSink, field: string, message: string, fix: string): void {
  sink.failures.push({
    file: sink.file,
    line: 1,
    code: "okf-shape",
    message: `${field}: ${message}`,
    fix,
  });
}

function validateTimestampField(
  sink: ValidationSink,
  field: string,
  value: YamlValue | undefined,
): { epochMs: number; value: string } | undefined {
  if (typeof value !== "string") {
    sink.failures.push({
      file: sink.file,
      line: 1,
      code: "invalid-timestamp",
      message: `${field}: expected ISO 8601 timestamp string with explicit UTC offset`,
      fix: `set ${field} to an ISO 8601 datetime with Z or ±HH:MM offset (e.g. 2026-12-16T12:00:00Z)`,
    });
    return undefined;
  }
  const parsed = parseIsoTimestamp(value);
  if (!parsed.ok) {
    sink.failures.push({
      file: sink.file,
      line: 1,
      code: "invalid-timestamp",
      message: `${field}: ${parsed.reason}`,
      fix: `set ${field} to a calendar-valid ISO 8601 datetime with explicit Z or ±HH:MM offset`,
    });
    return undefined;
  }
  return { epochMs: parsed.epochMs, value: parsed.value };
}

function validateStaleAfter(
  sink: ValidationSink,
  field: string,
  value: YamlValue | undefined,
  sourceLabel?: string,
): void {
  const parsed = validateTimestampField(sink, field, value);
  if (!parsed) return;
  if (sink.nowMs >= parsed.epochMs) {
    const scopeText = sourceLabel ? `${sink.file} (${sourceLabel})` : sink.file;
    sink.warnings.push({
      file: sink.file,
      field,
      ...(sourceLabel ? { source: sourceLabel } : {}),
      staleAfter: parsed.value,
      now: sink.nowIso,
      message: `freshness warning: ${scopeText} expired at ${parsed.value} (clock ${sink.nowIso}); recheck sources before relying on claims`,
    });
  }
}

function validateGenerated(sink: ValidationSink, field: string, value: YamlValue | undefined): void {
  if (!isYamlRecord(value)) {
    failShape(sink, field, "expected a mapping with optional by/at fields", `format ${field} as a YAML mapping`);
    return;
  }
  if (Object.hasOwn(value, "by") && nonEmptyString(value.by) === undefined) {
    failShape(sink, `${field}.by`, "expected a non-empty string", `set ${field}.by to a non-empty actor identifier`);
  }
  if (Object.hasOwn(value, "at")) {
    validateTimestampField(sink, `${field}.at`, value.at);
  }
}

function validateVerificationEntry(sink: ValidationSink, field: string, entry: YamlValue): void {
  if (!isYamlRecord(entry)) {
    failShape(
      sink,
      field,
      "expected a verification mapping with optional by/at fields",
      `format ${field} as a YAML mapping`,
    );
    return;
  }
  if (Object.hasOwn(entry, "by") && nonEmptyString(entry.by) === undefined) {
    failShape(sink, `${field}.by`, "expected a non-empty string", `set ${field}.by to a non-empty verifier identifier`);
  }
  if (Object.hasOwn(entry, "at")) {
    validateTimestampField(sink, `${field}.at`, entry.at);
  }
}

function validateVerified(sink: ValidationSink, field: string, value: YamlValue | undefined): void {
  if (Array.isArray(value)) {
    for (const [i, item] of value.entries()) {
      validateVerificationEntry(sink, `${field}[${i}]`, item);
    }
    return;
  }
  validateVerificationEntry(sink, field, value as YamlValue);
}

function validateWindowRange(
  sink: ValidationSink,
  field: string,
  obj: Record<string, YamlValue>,
  fromKey: string,
  toKey: string,
): void {
  const from = Object.hasOwn(obj, fromKey)
    ? validateTimestampField(sink, `${field}.${fromKey}`, obj[fromKey])
    : undefined;
  const to = Object.hasOwn(obj, toKey) ? validateTimestampField(sink, `${field}.${toKey}`, obj[toKey]) : undefined;
  if (from && to && from.epochMs > to.epochMs) {
    failShape(
      sink,
      field,
      `${fromKey} (${from.value}) must not be after ${toKey} (${to.value})`,
      `ensure ${field}.${fromKey} <= ${field}.${toKey}`,
    );
  }
}

function ownProp(obj: Record<string, YamlValue>, key: string): YamlValue | undefined {
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function validateUsageWindow(sink: ValidationSink, field: string, value: YamlValue | undefined): void {
  if (!isYamlRecord(value)) {
    failShape(
      sink,
      field,
      "expected a mapping with from/to or start/end timestamps",
      `format ${field} as a YAML mapping`,
    );
    return;
  }
  validateWindowRange(sink, field, value, "from", "to");
  validateWindowRange(sink, field, value, "start", "end");
}

function validateUsage(sink: ValidationSink, field: string, value: YamlValue | undefined): void {
  if (!isYamlRecord(value)) {
    failShape(sink, field, "expected a YAML mapping", `format ${field} as a YAML mapping`);
    return;
  }
  validateWindowRange(sink, field, value, "from", "to");
  validateWindowRange(sink, field, value, "start", "end");
  if (Object.hasOwn(value, "window")) {
    validateUsageWindow(sink, `${field}.window`, value.window);
  }
  if (Object.hasOwn(value, "last_used")) {
    validateTimestampField(sink, `${field}.last_used`, value.last_used);
  }
  if (Object.hasOwn(value, "at")) {
    validateTimestampField(sink, `${field}.at`, value.at);
  }
}

function sourceEntryLabel(entry: Record<string, YamlValue>, fallback: string): string {
  return (
    nonEmptyString(ownProp(entry, "id")) ??
    nonEmptyString(ownProp(entry, "ref")) ??
    nonEmptyString(ownProp(entry, "path")) ??
    nonEmptyString(ownProp(entry, "url")) ??
    fallback
  );
}

function validateSourceEntry(sink: ValidationSink, field: string, entry: YamlValue | undefined): void {
  if (typeof entry === "string") {
    if (entry.trim().length === 0) {
      failShape(sink, field, "source string must be non-empty", `provide a non-empty source reference at ${field}`);
    }
    return;
  }
  if (!isYamlRecord(entry)) {
    failShape(sink, field, "expected a non-empty string or source mapping", `format ${field} as a string or mapping`);
    return;
  }
  for (const refKey of ["ref", "path", "url"] as const) {
    if (Object.hasOwn(entry, refKey) && nonEmptyString(entry[refKey]) === undefined) {
      failShape(
        sink,
        `${field}.${refKey}`,
        "expected a non-empty string",
        `set ${field}.${refKey} to a non-empty string`,
      );
    }
  }
  if (Object.hasOwn(entry, "last_modified")) {
    validateTimestampField(sink, `${field}.last_modified`, entry.last_modified);
  }
  if (Object.hasOwn(entry, "stale_after")) {
    validateStaleAfter(sink, `${field}.stale_after`, entry.stale_after, sourceEntryLabel(entry, field));
  }
  if (Object.hasOwn(entry, "verified")) {
    validateVerified(sink, `${field}.verified`, entry.verified);
  }
  if (Object.hasOwn(entry, "generated")) {
    validateGenerated(sink, `${field}.generated`, entry.generated);
  }
  if (Object.hasOwn(entry, "usage_window")) {
    validateUsageWindow(sink, `${field}.usage_window`, entry.usage_window);
  }
  if (Object.hasOwn(entry, "usage")) {
    validateUsage(sink, `${field}.usage`, entry.usage);
  }
  if (Object.hasOwn(entry, "at")) {
    validateTimestampField(sink, `${field}.at`, entry.at);
  }
}

function validateSources(sink: ValidationSink, value: YamlValue | undefined): void {
  if (!Array.isArray(value)) {
    failShape(sink, "sources", "expected a YAML sequence of source references", "format sources as a YAML list");
    return;
  }
  for (const [i, entry] of value.entries()) {
    validateSourceEntry(sink, `sources[${i}]`, entry);
  }
}

function validateOptionalTimestampFamilies(sink: ValidationSink, frontmatter: Record<string, YamlValue>): void {
  if (Object.hasOwn(frontmatter, "generated")) validateGenerated(sink, "generated", frontmatter.generated);
  if (Object.hasOwn(frontmatter, "verified")) validateVerified(sink, "verified", frontmatter.verified);
  if (Object.hasOwn(frontmatter, "last_modified")) {
    validateTimestampField(sink, "last_modified", frontmatter.last_modified);
  }
  if (Object.hasOwn(frontmatter, "stale_after")) {
    validateStaleAfter(sink, "stale_after", frontmatter.stale_after);
  }
  if (Object.hasOwn(frontmatter, "usage_window")) {
    validateUsageWindow(sink, "usage_window", frontmatter.usage_window);
  }
  if (Object.hasOwn(frontmatter, "usage")) validateUsage(sink, "usage", frontmatter.usage);
  if (Object.hasOwn(frontmatter, "sources")) validateSources(sink, frontmatter.sources);
  if (Object.hasOwn(frontmatter, "source")) validateSourceEntry(sink, "source", frontmatter.source);
}

function validateOptionalStandardFields(sink: ValidationSink, frontmatter: Record<string, YamlValue>): void {
  for (const key of ["title", "description", "status"] as const) {
    if (Object.hasOwn(frontmatter, key) && nonEmptyString(frontmatter[key]) === undefined) {
      failShape(sink, key, "expected a non-empty string", `set ${key} to a non-empty string`);
    }
  }
  for (const listKey of ["tags", "aliases"] as const) {
    if (!Object.hasOwn(frontmatter, listKey)) continue;
    const raw = frontmatter[listKey];
    if (!Array.isArray(raw) || raw.some((item) => nonEmptyString(item) === undefined)) {
      failShape(
        sink,
        listKey,
        "expected a list of non-empty strings",
        `format ${listKey} as a list of non-empty strings`,
      );
    }
  }
}

function isPositiveInteger(value: YamlValue | undefined): boolean {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function validateCandidateProvenance(sink: ValidationSink, frontmatter: Record<string, YamlValue>): void {
  const status = ownProp(frontmatter, "status");
  if (status !== "pending") {
    sink.failures.push({
      file: sink.file,
      line: 1,
      code: "candidate-status",
      message: `unresolved candidate must declare status: pending (got ${JSON.stringify(status ?? null)})`,
      fix: 'set "status: pending" in candidate frontmatter; remove the candidate when promoted to wiki/',
    });
  }
  const sources = ownProp(frontmatter, "sources");
  const source = ownProp(frontmatter, "source");
  const hasSourcesArray = Array.isArray(sources) && sources.length > 0;
  const hasSingleSource =
    nonEmptyString(source) !== undefined || (isYamlRecord(source) && Object.keys(source).length > 0);
  if (!hasSourcesArray && !hasSingleSource) {
    sink.failures.push({
      file: sink.file,
      line: 1,
      code: "candidate-provenance",
      message: "candidate must declare source provenance via non-empty sources or source",
      fix: "add at least one source reference under sources: in candidate frontmatter",
    });
  }
  const ticket = ownProp(frontmatter, "ticket");
  const pr = ownProp(frontmatter, "pr");
  const hasTicket = nonEmptyString(ticket) !== undefined || isPositiveInteger(ticket);
  const hasPr = isPositiveInteger(pr);
  if (!hasTicket && !hasPr) {
    sink.failures.push({
      file: sink.file,
      line: 1,
      code: "candidate-provenance",
      message: "candidate must declare ticket or pr provenance reference",
      fix: "add a non-empty ticket: or positive integer pr: field to candidate frontmatter",
    });
  }
}

export function validateOkfFrontmatter(params: {
  file: string;
  kind: WikiPageKind;
  hasFrontmatter: boolean;
  value?: YamlValue;
  nowMs: number;
  nowIso: string;
}): { failures: WikiFailure[]; warnings: WikiWarning[] } {
  const sink: ValidationSink = {
    file: params.file,
    nowMs: params.nowMs,
    nowIso: params.nowIso,
    failures: [],
    warnings: [],
  };

  if (!Number.isFinite(params.nowMs)) {
    sink.failures.push({
      file: params.file,
      line: 1,
      code: "invalid-clock",
      message: "invalid evaluation clock (expected finite epoch milliseconds)",
      fix: "provide a valid finite clock when evaluating OKF timestamps",
    });
    return { failures: sink.failures, warnings: sink.warnings };
  }

  if (params.kind === "active-log") {
    if (params.hasFrontmatter) {
      sink.failures.push({
        file: params.file,
        line: 1,
        code: "malformed-reserved-file",
        message: "wiki/log.md must be frontmatter-free",
        fix: "remove YAML frontmatter from wiki/log.md and start with a Markdown heading",
      });
    }
    return { failures: sink.failures, warnings: sink.warnings };
  }

  if (!params.hasFrontmatter) {
    if (params.kind === "nested-index") return { failures: [], warnings: [] };
    const expected =
      params.kind === "root-index"
        ? `add YAML frontmatter declaring okf_version: "${OKF_VERSION}"`
        : "add YAML frontmatter declaring a non-empty type field";
    sink.failures.push({
      file: params.file,
      line: 1,
      code: params.kind === "root-index" ? "malformed-reserved-file" : "missing-frontmatter",
      message: `${params.file} is missing required YAML frontmatter`,
      fix: expected,
    });
    return { failures: sink.failures, warnings: sink.warnings };
  }

  if (!isYamlRecord(params.value)) {
    sink.failures.push({
      file: params.file,
      line: 1,
      code: params.kind === "root-index" ? "malformed-reserved-file" : "okf-shape",
      message: "YAML frontmatter root must be a mapping",
      fix: "replace frontmatter root with a YAML mapping",
    });
    return { failures: sink.failures, warnings: sink.warnings };
  }

  const fm = params.value;
  const okfVersion = ownProp(fm, "okf_version");
  const typeVal = ownProp(fm, "type");
  if (params.kind === "root-index") {
    if (okfVersion !== OKF_VERSION) {
      sink.failures.push({
        file: params.file,
        line: 1,
        code: "malformed-reserved-file",
        message: `wiki/index.md must declare quoted okf_version: "${OKF_VERSION}" (got ${JSON.stringify(okfVersion ?? null)})`,
        fix: `set okf_version: "${OKF_VERSION}" in wiki/index.md frontmatter`,
      });
    }
    if (Object.hasOwn(fm, "type") && nonEmptyString(typeVal) === undefined) {
      failShape(sink, "type", "expected a non-empty string when present", "omit type or set a non-empty string");
    }
  } else if (params.kind === "nested-index") {
    if (Object.hasOwn(fm, "okf_version") && okfVersion !== OKF_VERSION) {
      failShape(sink, "okf_version", `expected quoted "${OKF_VERSION}"`, `set okf_version: "${OKF_VERSION}"`);
    }
    if (Object.hasOwn(fm, "type") && nonEmptyString(typeVal) === undefined) {
      failShape(sink, "type", "expected a non-empty string when present", "omit type or set a non-empty string");
    }
  } else {
    if (nonEmptyString(typeVal) === undefined) {
      failShape(
        sink,
        "type",
        "concept frontmatter requires a non-empty string type",
        "add a non-empty type: field to YAML frontmatter",
      );
    }
    if (Object.hasOwn(fm, "okf_version") && okfVersion !== OKF_VERSION) {
      failShape(sink, "okf_version", `expected quoted "${OKF_VERSION}"`, `set okf_version: "${OKF_VERSION}"`);
    }
  }

  validateOptionalStandardFields(sink, fm);
  validateOptionalTimestampFamilies(sink, fm);
  if (params.kind === "candidate") {
    validateCandidateProvenance(sink, fm);
  }
  return { failures: sink.failures, warnings: sink.warnings };
}
