import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { prBodyFromEvent, validatePrBody } from "../src/prBody.ts";

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function eventFile(content: string): string {
  const directory = mkdtempSync(join(tmpdir(), "superman-pr-body-"));
  directories.push(directory);
  const path = join(directory, "event.json");
  writeFileSync(path, content, "utf8");
  return path;
}

const validBody = [
  "Ticket: .scratch/demo/issues/01-feature.md",
  "",
  "## Summary",
  "",
  "Changes the thing.",
  "",
  "## Agent's choices for review",
  "",
  "none",
  "",
  "## Evidence",
  "",
  "Tests pass.",
  "",
  "## Merge Danger",
  "",
  "Low.",
  "",
  "## Rule conflict",
  "",
  "None.",
].join("\n");

test("accepts a body carrying every required section with content", () => {
  expect(validatePrBody(validBody)).toEqual({ ok: true });
});

test("ignores heading-shaped lines inside fenced code blocks", () => {
  const body = validBody.replace(
    "## Rule conflict\n\nNone.",
    [
      "~~~~markdown title",
      "## Rule conflict",
      "",
      "None.",
      "~~~",
      "still inside the four-tilde fence",
      "~~~~   ",
      "",
      "## Rule conflict",
      "",
      "None.",
    ].join("\n"),
  );
  expect(validatePrBody(body)).toEqual({ ok: true });

  const missingInsideFence = validBody.replace(
    "## Rule conflict\n\nNone.",
    ["```md", "intro", "```not-a-close", "## Rule conflict", "", "None.", "```"].join("\n"),
  );
  expect(validatePrBody(missingInsideFence)).toEqual({ ok: false, missing: ["Rule conflict"] });

  const missingInsideTildeFence = validBody.replace(
    "## Rule conflict\n\nNone.",
    ["~~~~md", "## Rule conflict", "", "None.", "~~~~"].join("\n"),
  );
  expect(validatePrBody(missingInsideTildeFence)).toEqual({ ok: false, missing: ["Rule conflict"] });
});

test("does not treat short marker lines or mismatched fence characters as closing", () => {
  expect(validatePrBody(validBody.replace("## Rule conflict", "``\n\n## Rule conflict"))).toEqual({ ok: true });
  expect(validatePrBody(validBody.replace("## Rule conflict", "~~\n\n## Rule conflict"))).toEqual({ ok: true });
  expect(validatePrBody(validBody.replace("## Rule conflict", "`` inline ``\n\n## Rule conflict"))).toEqual({
    ok: true,
  });

  const mismatch = validBody.replace(
    "## Rule conflict\n\nNone.",
    ["```md", "intro", "~~~", "## Rule conflict", "", "None.", "```"].join("\n"),
  );
  expect(validatePrBody(mismatch)).toEqual({ ok: false, missing: ["Rule conflict"] });
});

test("closes fences only with the same character and at least the opening length", () => {
  const longerOpener = validBody.replace(
    "## Rule conflict\n\nNone.",
    ["````md", "intro", "```", "## Rule conflict", "", "None.", "````"].join("\n"),
  );
  expect(validatePrBody(longerOpener)).toEqual({ ok: false, missing: ["Rule conflict"] });
});

test("reports missing and empty required sections", () => {
  const result = validatePrBody("## Summary\n\nOnly a summary.\n\n## Evidence\n   \n");
  expect(result).toEqual({
    ok: false,
    missing: ["Agent's choices for review", "Evidence", "Merge Danger", "Rule conflict"],
  });
});

test("accepts subheadings inside a required section and ignores commented-out headings", () => {
  const withSubheading = validBody.replace("Tests pass.", "### Checks\n\n- Tests pass.");
  expect(validatePrBody(withSubheading)).toEqual({ ok: true });

  const commentedOut = validBody.replace("## Rule conflict\n\nNone.", "<!--\n## Rule conflict\n\nCommented out.\n-->");
  expect(validatePrBody(commentedOut)).toEqual({ ok: false, missing: ["Rule conflict"] });
});

test("does not strip hashes that are not preceded by whitespace", () => {
  expect(validatePrBody(validBody.replace("## Evidence", "## Evidence#"))).toEqual({
    ok: false,
    missing: ["Evidence"],
  });
  expect(validatePrBody(validBody.replace("## Evidence", "##\tEvidence  ###"))).toEqual({ ok: true });
});

test("requires non-empty content for each section", () => {
  const body = validBody.replace("Tests pass.", "");
  expect(validatePrBody(body)).toEqual({ ok: false, missing: ["Evidence"] });
});

test("prBodyFromEvent reads only pull_request event bodies and fails closed for invalid bodies", () => {
  const bodyPath = eventFile(JSON.stringify({ pull_request: { body: "complete" } }));
  expect(prBodyFromEvent({})).toBeUndefined();
  expect(
    prBodyFromEvent({
      GITHUB_EVENT_NAME: "push",
      GITHUB_EVENT_PATH: eventFile(JSON.stringify({ pull_request: { body: "ignored" } })),
    }),
  ).toBeUndefined();
  expect(prBodyFromEvent({ GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: bodyPath })).toBe("complete");
  expect(
    prBodyFromEvent({
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventFile(JSON.stringify({ pull_request: {} })),
    }),
  ).toBe("");
  expect(
    prBodyFromEvent({
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventFile(JSON.stringify({ pull_request: { body: 7 } })),
    }),
  ).toBe("");
  expect(
    prBodyFromEvent({
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventFile(JSON.stringify({ pull_request: null })),
    }),
  ).toBe("");
  expect(
    prBodyFromEvent({
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventFile("null"),
    }),
  ).toBe("");
  expect(() =>
    prBodyFromEvent({
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventFile("{broken"),
    }),
  ).toThrow();
  expect(() => prBodyFromEvent({ GITHUB_EVENT_NAME: "pull_request" })).toThrow();
});
