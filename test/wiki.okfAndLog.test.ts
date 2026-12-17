import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  extractArchivedPrEntries,
  parseActiveLog,
  resolveWikiPrIdentity,
  validatePrLogTransition,
} from "../src/wiki/log.ts";
import { classifyWikiMarkdown, validateOkfFrontmatter } from "../src/wiki/okf.ts";
import type { YamlValue } from "../src/wiki/types.ts";
import { responderHost } from "./support/execHost.ts";

const NOW_ISO = "2026-12-16T12:00:00.000Z";
const NOW_MS = Date.parse(NOW_ISO);
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("OKF frontmatter shape and timestamp family validation", () => {
  test.each([
    { label: "root index", path: "wiki/index.md", expected: "root-index" },
    { label: "nested index", path: "wiki/sub/index.md", expected: "nested-index" },
    { label: "active log", path: "wiki/log.md", expected: "active-log" },
    { label: "candidate", path: ".superman/vault/candidates/idea.md", expected: "candidate" },
    { label: "concept", path: "wiki/concepts/arch.md", expected: "concept" },
    { label: "log archive concept", path: "wiki/archives/log-2025.md", expected: "concept" },
  ])("classifies $label page kind", ({ path, expected }) => {
    expect(classifyWikiMarkdown(path)).toBe(expected);
  });

  test("preserves unknown OKF types, unknown keys, and omitted optional timestamps", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/custom.md",
      kind: "concept",
      hasFrontmatter: true,
      value: {
        type: "custom-domain-entity",
        extra_key: { arbitrary: [1, true, "ok"] },
      },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res).toEqual({ failures: [], warnings: [] });
  });

  test("accepts all optional timestamp families with single verified form and per-source usage overrides", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/full.md",
      kind: "concept",
      hasFrontmatter: true,
      value: {
        type: "metric",
        okf_version: "0.2",
        title: "Metric",
        description: "Summary",
        status: "stable",
        tags: ["core"],
        aliases: ["m"],
        generated: { by: "agent:bot", at: "2026-12-10T08:00:00Z" },
        verified: { by: "human:alice", at: "2026-12-11T09:00:00+02:00" },
        last_modified: "2026-12-12T10:00:00.500-05:00",
        stale_after: "2027-01-01T00:00:00Z",
        usage_window: { from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" },
        usage: {
          from: "2026-11-01T00:00:00Z",
          to: "2026-12-01T00:00:00Z",
          start: "2026-11-01T00:00:00Z",
          end: "2026-12-01T00:00:00Z",
          window: { from: "2026-11-01T00:00:00Z", to: "2026-12-01T00:00:00Z" },
          last_used: "2026-12-15T00:00:00Z",
          at: "2026-12-15T00:00:00Z",
        },
        sources: [
          "raw/doc.md",
          {
            id: "src-1",
            ref: "raw/data.md",
            path: "raw/data.md",
            url: "https://example.invalid",
            last_modified: "2026-12-09T00:00:00Z",
            stale_after: "2027-02-01T00:00:00Z",
            verified: [{ by: "human:bob", at: "2026-12-11T10:00:00Z" }],
            generated: { by: "process:ci", at: "2026-12-08T00:00:00Z" },
            usage_window: { from: "2026-10-01T00:00:00Z", to: "2026-11-01T00:00:00Z" },
            usage: { last_used: "2026-12-01T00:00:00Z" },
            at: "2026-12-09T00:00:00Z",
          },
        ],
      },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res).toEqual({ failures: [], warnings: [] });
  });

  test("emits page-level freshness warning when injected clock reaches stale_after", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/aging.md",
      kind: "concept",
      hasFrontmatter: true,
      value: { type: "concept", stale_after: "2026-12-16T12:00:00Z" },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures).toEqual([]);
    expect(res.warnings).toEqual([
      expect.objectContaining({ file: "wiki/aging.md", field: "stale_after", staleAfter: "2026-12-16T12:00:00Z" }),
    ]);
  });

  test("emits source-level freshness warning when source stale_after has elapsed", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/aging.md",
      kind: "concept",
      hasFrontmatter: true,
      value: { type: "concept", sources: [{ id: "upstream", stale_after: "2026-12-15T00:00:00Z" }] },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures).toEqual([]);
    expect(res.warnings).toEqual([
      expect.objectContaining({ file: "wiki/aging.md", field: "sources[0].stale_after", source: "upstream" }),
    ]);
  });

  test.each([
    { label: "date-only generated.at", fm: { type: "note", generated: { at: "2026-12-10" } }, field: "generated.at" },
    {
      label: "date-only single verified.at",
      fm: { type: "note", verified: { at: "2026-12-10" } },
      field: "verified.at",
    },
    {
      label: "date-only list verified.at",
      fm: { type: "note", verified: [{ at: "2026-12-10" }] },
      field: "verified[0].at",
    },
    { label: "date-only last_modified", fm: { type: "note", last_modified: "2026-12-10" }, field: "last_modified" },
    { label: "date-only stale_after", fm: { type: "note", stale_after: "2026-12-10" }, field: "stale_after" },
    {
      label: "inverted usage_window",
      fm: { type: "note", usage_window: { from: "2026-12-10T00:00:00Z", to: "2026-12-01T00:00:00Z" } },
      field: "usage_window",
    },
    {
      label: "date-only source usage override",
      fm: { type: "note", sources: [{ usage_window: { from: "2026-12-01" } }] },
      field: "sources[0].usage_window.from",
    },
    {
      label: "date-only source last_modified",
      fm: { type: "note", sources: [{ last_modified: "2026-12-01" }] },
      field: "sources[0].last_modified",
      needle: "date-only",
    },
    {
      label: "date-only usage.from",
      fm: { type: "note", usage: { from: "2026-12-01" } },
      field: "usage.from",
      needle: "date-only",
    },
    {
      label: "date-only usage.start",
      fm: { type: "note", usage: { start: "2026-12-01" } },
      field: "usage.start",
      needle: "date-only",
    },
    {
      label: "date-only usage.window.to",
      fm: { type: "note", usage: { window: { to: "2026-12-01" } } },
      field: "usage.window.to",
      needle: "date-only",
    },
    {
      label: "date-only usage.last_used",
      fm: { type: "note", usage: { last_used: "2026-12-01" } },
      field: "usage.last_used",
      needle: "date-only",
    },
    {
      label: "date-only usage.at",
      fm: { type: "note", usage: { at: "2026-12-01" } },
      field: "usage.at",
      needle: "date-only",
    },
    {
      label: "date-only source verified",
      fm: { type: "note", sources: [{ verified: { at: "2026-12-01" } }] },
      field: "sources[0].verified.at",
      needle: "date-only",
    },
    {
      label: "date-only source generated",
      fm: { type: "note", sources: [{ generated: { at: "2026-12-01" } }] },
      field: "sources[0].generated.at",
      needle: "date-only",
    },
    {
      label: "date-only source usage.at",
      fm: { type: "note", sources: [{ usage: { at: "2026-12-01" } }] },
      field: "sources[0].usage.at",
      needle: "date-only",
    },
    {
      label: "date-only source at",
      fm: { type: "note", sources: [{ at: "2026-12-01" }] },
      field: "sources[0].at",
      needle: "date-only",
    },
    {
      label: "non-string timestamp value",
      fm: { type: "note", stale_after: 12345 },
      field: "stale_after",
      needle: "expected ISO 8601 timestamp string",
    },
  ])("rejects invalid timestamp in $label", ({ fm, field, needle }) => {
    const res = validateOkfFrontmatter({
      file: "wiki/bad.md",
      kind: "concept",
      hasFrontmatter: true,
      value: fm as unknown as YamlValue,
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(
      res.failures.some(
        (f: { message: string }) => f.message.startsWith(`${field}:`) && f.message.includes(needle ?? ""),
      ),
    ).toBe(true);
  });

  test("accepts equal usage_window endpoints and single-bound ranges", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/window.md",
      kind: "concept",
      hasFrontmatter: true,
      value: {
        type: "note",
        usage_window: { from: "2026-12-01T00:00:00Z", to: "2026-12-01T00:00:00Z" },
        usage: { from: "2026-12-01T00:00:00Z", end: "2026-12-02T00:00:00Z" },
      },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures).toEqual([]);
  });

  test("accepts optional actor-only generated, verified, and source entries without timestamps", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/actor-only.md",
      kind: "concept",
      hasFrontmatter: true,
      value: {
        type: "concept",
        generated: { by: "human:alice" },
        verified: { by: "human:bob" },
        sources: [{ ref: "raw/a.md" }],
      },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res).toEqual({ failures: [], warnings: [] });
  });

  test("accepts root index declaring quoted okf_version 0.2 and optional type", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/index.md",
      kind: "root-index",
      hasFrontmatter: true,
      value: { okf_version: "0.2", type: "index" },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures).toEqual([]);
  });

  test.each([
    { label: "numeric unquoted okf_version", value: { okf_version: 0.2 }, needle: "got 0.2" },
    { label: "fictional v0.3 okf_version", value: { okf_version: "0.3" }, needle: 'got "0.3"' },
    { label: "missing okf_version", value: { title: "Index" }, needle: "got null" },
    { label: "non-mapping root index", value: ["list"], needle: "root must be a mapping" },
  ])("rejects root index with $label", ({ value, needle }) => {
    const res = validateOkfFrontmatter({
      file: "wiki/index.md",
      kind: "root-index",
      hasFrontmatter: true,
      value: value as unknown as YamlValue,
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures[0]?.code).toBe("malformed-reserved-file");
    expect(res.failures[0]?.message).toContain(needle);
  });

  test("rejects root index with empty optional type field", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/index.md",
      kind: "root-index",
      hasFrontmatter: true,
      value: { okf_version: "0.2", type: "   " },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures[0]?.code).toBe("okf-shape");
    expect(res.failures[0]?.message).toContain("type:");
  });

  test("rejects root index without frontmatter as malformed reserved file", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/index.md",
      kind: "root-index",
      hasFrontmatter: false,
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures[0]?.code).toBe("malformed-reserved-file");
    expect(res.failures[0]?.fix).toContain("okf_version");
  });

  test("accepts frontmatter-free active log file", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/log.md",
      kind: "active-log",
      hasFrontmatter: false,
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res).toEqual({ failures: [], warnings: [] });
  });

  test("rejects frontmatter on active log file", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/log.md",
      kind: "active-log",
      hasFrontmatter: true,
      value: { type: "log" },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures[0]?.code).toBe("malformed-reserved-file");
  });

  test("rejects concept page without frontmatter", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/concept.md",
      kind: "concept",
      hasFrontmatter: false,
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures[0]?.code).toBe("missing-frontmatter");
    expect(res.failures[0]?.fix).toContain("type");
  });

  test("accepts frontmatter-free nested index page", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/sub/index.md",
      kind: "nested-index",
      hasFrontmatter: false,
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures).toEqual([]);
  });

  test("accepts nested index with valid optional okf_version and type", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/sub/index.md",
      kind: "nested-index",
      hasFrontmatter: true,
      value: { okf_version: "0.2", type: "index" },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures).toEqual([]);
  });

  test("accepts nested index with frontmatter omitting okf_version and type", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/sub/index.md",
      kind: "nested-index",
      hasFrontmatter: true,
      value: { title: "Sub Index" },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures).toEqual([]);
  });

  test("rejects invalid optional okf_version on nested index", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/sub/index.md",
      kind: "nested-index",
      hasFrontmatter: true,
      value: { okf_version: "0.3" },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures.map((f: { message: string }) => f.message)).toEqual([expect.stringContaining("okf_version:")]);
  });

  test("rejects empty optional type on nested index", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/sub/index.md",
      kind: "nested-index",
      hasFrontmatter: true,
      value: { type: "" },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures.map((f: { message: string }) => f.message)).toEqual([expect.stringContaining("type:")]);
  });

  test("rejects concept page missing type or declaring invalid okf_version", () => {
    const res = validateOkfFrontmatter({
      file: "wiki/concept.md",
      kind: "concept",
      hasFrontmatter: true,
      value: { okf_version: "0.3" },
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures).toHaveLength(2);
    expect(res.failures[0]?.message).toContain("type:");
    expect(res.failures[1]?.message).toContain("okf_version:");
  });

  test.each([
    {
      label: "sources array and string ticket",
      fm: { type: "concept", status: "pending", sources: ["raw/a.md"], ticket: "28" },
    },
    {
      label: "single string source and int ticket",
      fm: { type: "concept", status: "pending", source: "raw/a.md", ticket: 28 },
    },
    {
      label: "mapping source and int pr",
      fm: { type: "concept", status: "pending", source: { path: "raw/a.md" }, pr: 42 },
    },
  ])("accepts pending candidate with $label", ({ fm }) => {
    const res = validateOkfFrontmatter({
      file: ".superman/vault/candidates/idea.md",
      kind: "candidate",
      hasFrontmatter: true,
      value: fm as unknown as YamlValue,
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures).toEqual([]);
  });

  test.each([
    {
      label: "missing status",
      fm: { type: "concept", sources: ["raw/a.md"], ticket: "28" },
      code: "candidate-status",
      needle: "got null",
    },
    {
      label: "non-pending status",
      fm: { type: "concept", status: "accepted", sources: ["raw/a.md"], ticket: "28" },
      code: "candidate-status",
      needle: '"accepted"',
    },
    {
      label: "empty sources array",
      fm: { type: "concept", status: "pending", sources: [], ticket: "28" },
      code: "candidate-provenance",
      needle: "source provenance",
    },
    {
      label: "empty source mapping",
      fm: { type: "concept", status: "pending", source: {}, ticket: "28" },
      code: "candidate-provenance",
      needle: "source provenance",
    },
    {
      label: "zero ticket integer",
      fm: { type: "concept", status: "pending", source: "raw/a.md", ticket: 0 },
      code: "candidate-provenance",
      needle: "ticket or pr",
    },
    {
      label: "float ticket number",
      fm: { type: "concept", status: "pending", source: "raw/a.md", ticket: 1.5 },
      code: "candidate-provenance",
      needle: "ticket or pr",
    },
    {
      label: "zero pr integer",
      fm: { type: "concept", status: "pending", source: "raw/a.md", pr: 0 },
      code: "candidate-provenance",
      needle: "ticket or pr",
    },
    {
      label: "float pr number",
      fm: { type: "concept", status: "pending", source: "raw/a.md", pr: 1.5 },
      code: "candidate-provenance",
      needle: "ticket or pr",
    },
    {
      label: "string pr value",
      fm: { type: "concept", status: "pending", source: "raw/a.md", pr: "42" },
      code: "candidate-provenance",
      needle: "ticket or pr",
    },
  ])("rejects candidate with $label", ({ fm, code, needle }) => {
    const res = validateOkfFrontmatter({
      file: ".superman/vault/candidates/idea.md",
      kind: "candidate",
      hasFrontmatter: true,
      value: fm as unknown as YamlValue,
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures[0]?.code).toBe(code);
    expect(res.failures[0]?.message).toContain(needle);
  });

  test.each([
    { label: "null generated", fm: { type: "note", generated: null }, field: "generated" },
    { label: "non-mapping generated", fm: { type: "note", generated: "bad" }, field: "generated" },
    { label: "whitespace generated.by", fm: { type: "note", generated: { by: "   " } }, field: "generated.by" },
    { label: "non-mapping verified", fm: { type: "note", verified: "bad" }, field: "verified" },
    { label: "empty verified.by", fm: { type: "note", verified: { by: "" } }, field: "verified.by" },
    { label: "non-mapping verified item", fm: { type: "note", verified: ["bad"] }, field: "verified[0]" },
    { label: "non-mapping usage_window", fm: { type: "note", usage_window: "bad" }, field: "usage_window" },
    { label: "non-mapping usage", fm: { type: "note", usage: "bad" }, field: "usage" },
    { label: "non-array sources", fm: { type: "note", sources: "bad" }, field: "sources" },
    { label: "whitespace string source", fm: { type: "note", sources: ["   "] }, field: "sources[0]" },
    { label: "numeric source entry", fm: { type: "note", sources: [42] }, field: "sources[0]" },
    { label: "empty source ref", fm: { type: "note", sources: [{ ref: "" }] }, field: "sources[0].ref" },
    { label: "empty title", fm: { type: "note", title: "" }, field: "title" },
    { label: "mixed valid and invalid tags", fm: { type: "note", tags: ["ok", ""] }, field: "tags" },
    { label: "non-mapping frontmatter root", fm: ["list"], field: "" },
  ])("rejects malformed OKF field shape $label", ({ fm, field }) => {
    const res = validateOkfFrontmatter({
      file: "wiki/bad-shape.md",
      kind: "concept",
      hasFrontmatter: true,
      value: fm as unknown as YamlValue,
      nowMs: NOW_MS,
      nowIso: NOW_ISO,
    });
    expect(res.failures.length).toBeGreaterThan(0);
    expect(res.failures[0]?.code).toBe("okf-shape");
    if (field) expect(res.failures[0]?.message).toContain(field);
  });
});

describe("Active log parsing, archive discovery, and PR transitions", () => {
  test("parses frontmatter-free newest-first log entries including no-promotion outcomes", () => {
    const parsed = parseActiveLog(
      [
        "# Wiki Update Log",
        "",
        "##   2026-12-16",
        "",
        "- PR  #5: no-promotion — note ## 2026-01-01 and merged: nope or merged: 123456 or merged: 2026-12-1 or merged at 2026-12-1 or merged: abcd-ef-gh",
        "",
        "```PR #777",
        "## 2020-01-01",
        "- PR #999: ignored inside fence",
        "```",
        "",
        "## 2026-12-15",
        "",
        "- PR #41: added architecture overview (squash commit xyz1234 is not hex)",
        "",
      ].join("\n"),
    );
    expect(parsed.failures).toEqual([]);
    expect([...parsed.entries.keys()]).toEqual([5, 41]);
    expect(parsed.entries.get(5)?.line).toBe(5);
    expect(parsed.entries.get(41)?.line).toBe(14);
  });

  test("accepts single-heading active log without date order warning", () => {
    const parsed = parseActiveLog("# Log\n## 2026-12-16\n- PR #7: single heading\n");
    expect(parsed.failures).toEqual([]);
    expect(parsed.entries.get(7)?.line).toBe(3);
  });

  test.each([
    {
      label: "frontmatter in active log",
      content: "---\ntype: log\n---\n## 2026-12-16\n",
      code: "malformed-reserved-file",
      line: 1,
    },
    { label: "timestamp heading", content: "# Log\n## 2026-12-16T10:00:00Z\n", code: "malformed-log-heading", line: 2 },
    {
      label: "invalid calendar date heading",
      content: "# Log\n## 2026-02-29\n",
      code: "malformed-log-heading",
      line: 2,
    },
    {
      label: "ascending date order",
      content: "# Log\n## 2026-12-15\n## 2026-12-16\n",
      code: "log-date-order",
      line: 3,
    },
    {
      label: "duplicate date heading",
      content: "# Log\n## 2026-12-16\n## 2026-12-16\n",
      code: "log-date-order",
      line: 3,
    },
    { label: "entry before date heading", content: "# Log\n- PR #42: orphan\n", code: "malformed-log-entry", line: 2 },
    {
      label: "leading zero PR number",
      content: "# Log\n## 2026-12-16\n- PR #042: bad\n",
      code: "malformed-log-entry",
      line: 3,
    },
    {
      label: "duplicate PR in active log",
      content: "# Log\n## 2026-12-16\n- PR #42: first\n- PR #42: second\n",
      code: "duplicate-pr-log-entry",
      line: 4,
    },
    {
      label: "fake merged_at colon",
      content: "# Log\n## 2026-12-16\n- PR #42: merged_at: 2026-12-16T12:00:00Z\n",
      code: "fake-merge-metadata",
      line: 3,
    },
    {
      label: "fake merged_at spaced equals",
      content: "# Log\n## 2026-12-16\n- PR #42: merged_at = 2026-12-16T12:00:00Z\n",
      code: "fake-merge-metadata",
      line: 3,
    },
    {
      label: "fake squash_sha field",
      content: "# Log\n## 2026-12-16\n- PR #42: squash_sha: deadbeef\n",
      code: "fake-merge-metadata",
      line: 3,
    },
    {
      label: "fake merge commit SHA",
      content: "# Log\n## 2026-12-16\n- PR #42: merge commit abcdef123456\n",
      code: "fake-merge-metadata",
      line: 3,
    },
    {
      label: "fake merge sha tight colon",
      content: "# Log\n## 2026-12-16\n- PR #42: merge sha:abcdef1\n",
      code: "fake-merge-metadata",
      line: 3,
    },
    {
      label: "fake merged on multi-space date",
      content: "# Log\n## 2026-12-16\n- PR #42: merged  on  2026-12-16\n",
      code: "fake-merge-metadata",
      line: 3,
    },
    {
      label: "fake merged tight colon date",
      content: "# Log\n## 2026-12-16\n- PR #42: merged:2026-12-16\n",
      code: "fake-merge-metadata",
      line: 3,
    },
    {
      label: "fake merged colon hex sha",
      content: "# Log\n## 2026-12-16\n- PR #42: merged : abcdef1\n",
      code: "fake-merge-metadata",
      line: 3,
    },
  ])("rejects malformed active log $label", ({ content, code, line }) => {
    const parsed = parseActiveLog(content);
    expect(parsed.failures).toContainEqual(expect.objectContaining({ code, line }));
  });

  test("ignores fenced blocks and prose mentions when extracting archived PR entries", () => {
    const archived = extractArchivedPrEntries(
      new Map([
        [
          "wiki/log-2026.md",
          [
            "Prose mentioning PR #88 and inline - PR #89 are ignored.",
            "```",
            "- PR #99: fenced example",
            "```",
            "- non-PR archive bullet note",
            "  - PR  #5: indented first entry",
            "- PR #5: repeated in same archive",
            "  - PR  #8: multi-space entry",
            "### PR #123: heading entry",
          ].join("\n"),
        ],
      ]),
    );
    expect(archived.failures).toEqual([]);
    expect([...archived.entries.keys()]).toEqual([5, 8, 123]);
  });

  test("fails when required PR identity is unverified or missing a PR number", () => {
    const base = {
      headLog: parseActiveLog("# Log\n## 2026-12-16\n- PR #42: entry\n"),
      baseArchivedPrs: new Map<number, string>(),
      headArchivedPrs: new Map<number, string>(),
      headArchiveFailures: [],
    };
    const unverifiedDefault = validatePrLogTransition({
      ...base,
      prIdentity: { required: true, source: "forge-api", verified: false },
    });
    expect(unverifiedDefault[0]).toMatchObject({
      code: "unverified-pr-identity",
      message: "cannot verify current PR number against forge context",
    });
    const missingNumber = validatePrLogTransition({
      ...base,
      prIdentity: { required: true, source: "forge-api", verified: true },
    });
    expect(missingNumber[0]?.code).toBe("unverified-pr-identity");
  });

  test("rejects missing newly prepared PR entry in active log", () => {
    const failures = validatePrLogTransition({
      prIdentity: { required: true, number: 55, source: "github-event", verified: true },
      headLog: parseActiveLog("# Log\n## 2026-12-16\n- PR #42: other\n"),
      baseArchivedPrs: new Map(),
      headArchivedPrs: new Map(),
      headArchiveFailures: [],
    });
    expect(failures.some((f: { code: string }) => f.code === "missing-pr-log-entry")).toBe(true);
  });

  test("rejects reusing an archived base PR entry without a baseLog snapshot", () => {
    const failures = validatePrLogTransition({
      prIdentity: { required: true, number: 10, source: "github-event", verified: true },
      headLog: parseActiveLog("# Log\n## 2026-12-16\n- PR #10: reused\n"),
      baseArchivedPrs: new Map([[10, "wiki/log-2025.md"]]),
      headArchivedPrs: new Map(),
      headArchiveFailures: [],
    });
    expect(failures.some((f: { code: string }) => f.code === "old-pr-log-entry")).toBe(true);
  });

  test("rejects reusing an old base PR entry as the current PR entry", () => {
    const baseLog = parseActiveLog("# Log\n## 2026-12-15\n- PR #10: initial\n");
    const failures = validatePrLogTransition({
      prIdentity: { required: true, number: 10, source: "github-event", verified: true },
      headLog: baseLog,
      baseLog,
      baseArchivedPrs: new Map(),
      headArchivedPrs: new Map(),
      headArchiveFailures: [],
    });
    expect(failures.some((f: { code: string }) => f.code === "old-pr-log-entry")).toBe(true);
  });

  test("rejects rewriting or deleting an existing base PR entry without archiving", () => {
    const baseLog = parseActiveLog("# Log\n## 2026-12-15\n- PR #10: initial\n");
    const failures = validatePrLogTransition({
      prIdentity: { required: true, number: 42, source: "github-event", verified: true },
      headLog: parseActiveLog("# Log\n## 2026-12-16\n- PR #42: replaced old entry\n"),
      baseLog,
      baseArchivedPrs: new Map(),
      headArchivedPrs: new Map(),
      headArchiveFailures: [],
    });
    expect(failures.some((f: { code: string }) => f.code === "rewritten-log-entry")).toBe(true);
  });

  test("accepts moving an older PR log entry into an indexed concept archive", () => {
    const baseLog = parseActiveLog("# Log\n## 2026-12-15\n- PR #10: initial\n");
    const archived = extractArchivedPrEntries(new Map([["wiki/log-2026.md", "## 2026-12-15\n- PR #10: initial\n"]]));
    const failures = validatePrLogTransition({
      prIdentity: { required: true, number: 42, source: "github-event", verified: true },
      headLog: parseActiveLog("# Log\n## 2026-12-16\n- PR #42: archived older log entries\n"),
      baseLog,
      baseArchivedPrs: new Map(),
      headArchivedPrs: archived.entries,
      headArchiveFailures: archived.failures,
    });
    expect(failures).toEqual([]);
  });

  test("rejects PR number duplicated across active log and indexed archive", () => {
    const archived = extractArchivedPrEntries(new Map([["wiki/log-2026.md", "- PR #10: initial\n"]]));
    const failures = validatePrLogTransition({
      prIdentity: { required: false, source: "none", verified: false },
      headLog: parseActiveLog("# Log\n## 2026-12-15\n- PR #10: duplicate\n"),
      baseArchivedPrs: new Map(),
      headArchivedPrs: archived.entries,
      headArchiveFailures: archived.failures,
    });
    expect(failures).toEqual([expect.objectContaining({ code: "duplicate-pr-log-entry", line: 3 })]);
  });

  test("rejects PR number duplicated across two different archive pages", () => {
    const archived = extractArchivedPrEntries(
      new Map([
        ["wiki/log-2025.md", "- PR #10: first\n"],
        ["wiki/log-2026.md", "# Archive\n- PR #10: second\n"],
      ]),
    );
    expect(archived.failures).toEqual([expect.objectContaining({ code: "duplicate-pr-log-entry", line: 2 })]);
  });
});

describe("Forge PR identity resolution", () => {
  test("requires no PR number for staged pre-commit checks", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "pre-commit",
      staged: true,
      env: {},
    });
    expect(res).toEqual({
      ok: true,
      identity: {
        required: false,
        source: "none",
        verified: false,
        reason: "staged pre-commit check needs no PR number",
      },
    });
  });

  test("verifies PR number when staged check passes explicit claimedPr", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: true,
      claimedPr: 12,
      host: responderHost([[() => true, { stdout: JSON.stringify([{ number: 12, head: { ref: "ticket/demo-01" } }]) }]])
        .host,
      env: {},
    });
    expect(res).toEqual({
      ok: true,
      identity: { required: true, number: 12, source: "forge-api", verified: true },
    });
  });

  test.each([
    { label: "nightly stage", stage: "nightly" as const, branch: "ticket/x", env: {} },
    {
      label: "schedule event",
      stage: "wiki-check" as const,
      branch: "ticket/x",
      env: { GITHUB_EVENT_NAME: "schedule" },
    },
    {
      label: "workflow_dispatch event",
      stage: "wiki-check" as const,
      branch: "ticket/x",
      env: { GITHUB_EVENT_NAME: "workflow_dispatch" },
    },
    { label: "release event", stage: "wiki-check" as const, branch: "ticket/x", env: { GITHUB_EVENT_NAME: "release" } },
    {
      label: "release tag ref",
      stage: "wiki-check" as const,
      branch: "ticket/x",
      env: { GITHUB_REF: "refs/tags/v0.1.0" },
    },
    { label: "base branch main", stage: "wiki-check" as const, branch: "main", env: {} },
    { label: "detached head outside PR", stage: "wiki-check" as const, branch: "", env: {} },
  ])("invents no new PR on $label", async ({ stage, branch, env }) => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch,
      baseBranch: "main",
      stage,
      staged: false,
      env,
    });
    expect(res).toEqual({
      ok: true,
      identity: {
        required: false,
        source: "none",
        verified: false,
        reason: "main, nightly, or release context does not invent a new PR",
      },
    });
  });

  test("requires PR verification on main when explicit claimedPr is passed", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "main",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      claimedPr: 5,
      host: responderHost([[() => true, { stdout: JSON.stringify([{ number: 5 }]) }]]).host,
      env: {},
    });
    expect(res).toEqual({ ok: true, identity: { required: true, number: 5, source: "forge-api", verified: true } });
  });

  test("requires PR verification when GITHUB_REF only ends with refs/tags/ or detached head is pull_request", async () => {
    const host = responderHost([[() => true, { stdout: JSON.stringify([{ number: 1 }]) }]]).host;
    const tagSuffix = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      host,
      env: { GITHUB_REF: "refs/heads/refs/tags/" },
    });
    expect(tagSuffix).toEqual({
      ok: true,
      identity: { required: true, number: 1, source: "forge-api", verified: true },
    });

    const detachedPr = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      host,
      env: { GITHUB_EVENT_NAME: "pull_request" },
    });
    expect(detachedPr).toEqual({
      ok: true,
      identity: { required: true, number: 1, source: "forge-api", verified: true },
    });
  });

  test("verifies PR number from GitHub Actions pull_request event payload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "superman-wiki-event-"));
    tempDirs.push(dir);
    const eventPath = join(dir, "event.json");
    writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 1 } }));
    const res = await resolveWikiPrIdentity({
      cwd: dir,
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      claimedPr: 1,
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath },
    });
    expect(res).toEqual({
      ok: true,
      identity: { required: true, number: 1, source: "github-event", verified: true },
    });
  });

  test("reads GITHUB_EVENT_PATH on ci stage even without GITHUB_EVENT_NAME and ignores it on non-PR wiki-check", async () => {
    const dir = mkdtempSync(join(tmpdir(), "superman-wiki-event-"));
    tempDirs.push(dir);
    const eventPath = join(dir, "event.json");
    writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 88 } }));
    const ciRes = await resolveWikiPrIdentity({
      cwd: dir,
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "ci",
      staged: false,
      env: { GITHUB_EVENT_PATH: eventPath },
    });
    expect(ciRes).toEqual({
      ok: true,
      identity: { required: true, number: 88, source: "github-event", verified: true },
    });

    const nonPrRes = await resolveWikiPrIdentity({
      cwd: dir,
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      host: responderHost([[() => true, { stdout: JSON.stringify([{ number: 19 }]) }]]).host,
      env: { GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: eventPath },
    });
    expect(nonPrRes).toEqual({
      ok: true,
      identity: { required: true, number: 19, source: "forge-api", verified: true },
    });
  });

  test.each([
    { label: "missing event file", content: undefined, needle: "cannot read" },
    { label: "null JSON event", content: "null", needle: "valid positive pull_request.number" },
    { label: "missing pull_request key", content: "{}", needle: "valid positive pull_request.number" },
    {
      label: "string PR number",
      content: '{"pull_request":{"number":"77"}}',
      needle: "valid positive pull_request.number",
    },
    {
      label: "float PR number",
      content: '{"pull_request":{"number":1.5}}',
      needle: "valid positive pull_request.number",
    },
    { label: "zero PR number", content: '{"pull_request":{"number":0}}', needle: "valid positive pull_request.number" },
  ])("reports unverified identity on malformed event payload $label", async ({ content, needle }) => {
    const dir = mkdtempSync(join(tmpdir(), "superman-wiki-event-"));
    tempDirs.push(dir);
    const eventPath = join(dir, "event.json");
    if (content !== undefined) writeFileSync(eventPath, content);
    const res = await resolveWikiPrIdentity({
      cwd: dir,
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "ci",
      staged: false,
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath },
    });
    expect(res).toEqual({
      ok: true,
      identity: { required: true, source: "github-event", verified: false, reason: expect.stringContaining(needle) },
    });
  });

  test("rejects claimed PR number disagreeing with pull_request event payload", async () => {
    const dir = mkdtempSync(join(tmpdir(), "superman-wiki-event-"));
    tempDirs.push(dir);
    const eventPath = join(dir, "event.json");
    writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 77 } }));
    const res = await resolveWikiPrIdentity({
      cwd: dir,
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "ci",
      staged: false,
      claimedPr: 99,
      env: { GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: eventPath },
    });
    expect(res).toMatchObject({ ok: true, identity: { required: true, verified: false } });
  });

  test("fails closed when CI pull_request event file is absent", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "ci",
      staged: false,
      env: {},
    });
    expect(res).toMatchObject({ ok: true, identity: { required: true, verified: false } });
  });

  test("reports missing-tool when gh executable is missing during local PR verification", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      host: responderHost([[() => true, { throwNotFound: true }]]).host,
      env: {},
    });
    expect(res).toMatchObject({ ok: false, kind: "missing-tool" });
  });

  test("reports failed-command with error message when gh stdout overflows exec buffer", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      host: responderHost([[() => true, { status: 0, stdout: "x".repeat(1_100_000) }]]).host,
      env: {},
    });
    expect(res).toEqual({
      ok: false,
      kind: "failed-command",
      message: "gh api failed while verifying PR number for branch ticket/demo-01: spawn gh ENOBUFS",
    });
  });

  test("reports failed-command with trimmed stderr when gh api exits non-zero", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      host: responderHost([[() => true, { status: 1, stderr: "  auth failure  \n" }]]).host,
      env: {},
    });
    expect(res).toEqual({
      ok: false,
      kind: "failed-command",
      message: "gh api failed while verifying PR number for branch ticket/demo-01: auth failure",
    });
  });

  test("reports failed-command when gh api returns non-array JSON", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      host: responderHost([[() => true, { stdout: '{"message":"bad"}' }]]).host,
      env: {},
    });
    expect(res).toEqual({
      ok: false,
      kind: "failed-command",
      message: "gh api returned non-array payload while verifying PR number",
    });
  });

  test("filters invalid and foreign-branch forge PR items and matches boundary PR 1", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      host: responderHost([
        [
          () => true,
          {
            stdout: JSON.stringify([
              null,
              { number: "1" },
              { number: 1.5 },
              { number: 0 },
              { number: 2, head: { ref: "other-branch" } },
              { number: 1, head: { ref: "ticket/demo-01" } },
            ]),
          },
        ],
      ]).host,
      env: {},
    });
    expect(res).toEqual({ ok: true, identity: { required: true, number: 1, source: "forge-api", verified: true } });
  });

  test("rejects claimed PR number disagreeing with forge API result", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      claimedPr: 99,
      host: responderHost([[() => true, { stdout: JSON.stringify([{ number: 42, head: { ref: "ticket/demo-01" } }]) }]])
        .host,
      env: {},
    });
    expect(res).toEqual({
      ok: true,
      identity: {
        required: true,
        number: 42,
        source: "forge-api",
        verified: false,
        reason: 'claimed --pr #99 does not match forge-verified PR #42 for branch "ticket/demo-01"',
      },
    });
  });

  test("rejects free-form claimed PR number when forge reports no open PR for branch", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      host: responderHost([[() => true, { stdout: "[]" }]]).host,
      env: {},
    });
    expect(res).toEqual({
      ok: true,
      identity: {
        required: true,
        source: "forge-api",
        verified: false,
        reason: expect.stringContaining("no open forge PR found"),
      },
    });
  });

  test("rejects ambiguous forge state when multiple open PRs match branch", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      host: responderHost([
        [
          () => true,
          {
            stdout: JSON.stringify([
              { number: 42, head: { ref: "ticket/demo-01" } },
              { number: 43, head: { ref: "ticket/demo-01" } },
            ]),
          },
        ],
      ]).host,
      env: {},
    });
    expect(res).toMatchObject({ ok: true, identity: { required: true, verified: false } });
  });

  test("reports failed-command when gh api returns invalid JSON", async () => {
    const res = await resolveWikiPrIdentity({
      cwd: "/tmp",
      repo: "acme/widgets",
      branch: "ticket/demo-01",
      baseBranch: "main",
      stage: "wiki-check",
      staged: false,
      host: responderHost([[() => true, { stdout: "not-json" }]]).host,
      env: {},
    });
    expect(res).toEqual({
      ok: false,
      kind: "failed-command",
      message: "gh api returned unreadable JSON while verifying PR number",
    });
  });
});
