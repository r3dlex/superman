import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { bodySections, prBodyFromEvent, validatePrBody } from "../src/prBody.ts";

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

const allSections = ["Summary", "Agent's choices for review", "Evidence", "Merge Danger", "Rule conflict"] as const;

test("accepts a body carrying every required section with content", () => {
  expect(validatePrBody(validBody)).toEqual({ ok: true });
  expect(validatePrBody(validBody.replaceAll("\n", "\r\n"))).toEqual({ ok: true });
});

test("recognizes required sections only as level-two ATX headings with valid spacing and indentation", () => {
  expect(validatePrBody(validBody.replace("## Summary", "Text ## Summary"))).toEqual({
    ok: false,
    missing: ["Summary"],
  });
  expect(validatePrBody(validBody.replace("## Summary", "a# Summary"))).toEqual({
    ok: false,
    missing: ["Summary"],
  });
  expect(validatePrBody(validBody.replace("## Summary", "# Summary"))).toEqual({
    ok: false,
    missing: ["Summary"],
  });
  expect(validatePrBody(validBody.replace("## Evidence", "# Evidence"))).toEqual({
    ok: false,
    missing: ["Evidence"],
  });
  expect(validatePrBody(validBody.replace("## Summary", "####### Summary"))).toEqual({
    ok: false,
    missing: ["Summary"],
  });
  expect(validatePrBody(validBody.replace("## Summary", "##  Summary"))).toEqual({ ok: true });
  expect(validatePrBody(validBody.replace("## Summary", "##\tSummary"))).toEqual({ ok: true });
  expect(validatePrBody(validBody.replace("## Summary", "  ## Summary"))).toEqual({ ok: true });
  expect(validatePrBody(validBody.replace("## Summary", "   ## Summary"))).toEqual({ ok: true });
  expect(validatePrBody(validBody.replace("## Summary", "    ## Summary"))).toEqual({
    ok: false,
    missing: ["Summary"],
  });
  expect(validatePrBody(validBody.replace("## Summary", "##Summary"))).toEqual({
    ok: false,
    missing: ["Summary"],
  });
  expect(validatePrBody(validBody.replace("## Summary", "## summary"))).toEqual({ ok: true });
  expect(validatePrBody(validBody.replace("## Summary", "## Summary   "))).toEqual({ ok: true });
  expect(validatePrBody(validBody.replace("## Summary", "## Summary ###   "))).toEqual({ ok: true });

  const nested = [
    "## Summary",
    "done",
    "",
    "### Agent's choices for review",
    "none",
    "",
    "### Evidence",
    "ok",
    "",
    "### Merge Danger",
    "Low",
    "",
    "### Rule conflict",
    "None.",
  ].join("\n");
  expect(validatePrBody(nested)).toEqual({
    ok: false,
    missing: ["Agent's choices for review", "Evidence", "Merge Danger", "Rule conflict"],
  });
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

  const fencedEvidence = validBody.replace("Tests pass.", ["```", "code", "```", "Tests pass."].join("\n"));
  expect(validatePrBody(fencedEvidence)).toEqual({ ok: true });
});

test("handles leading-space fences as indentation and four-space fences as ordinary content", () => {
  const hiddenByIndentedFence = validBody.replace(
    "## Rule conflict\n\nNone.",
    ["  ```md", "  ## Rule conflict", "", "  None.", "  ```"].join("\n"),
  );
  expect(validatePrBody(hiddenByIndentedFence)).toEqual({ ok: false, missing: ["Rule conflict"] });

  const hiddenByThreeSpaceFence = validBody.replace(
    "## Rule conflict\n\nNone.",
    ["   ```md", "   ## Rule conflict", "", "   None.", "   ```"].join("\n"),
  );
  expect(validatePrBody(hiddenByThreeSpaceFence)).toEqual({ ok: false, missing: ["Rule conflict"] });

  const fourSpaceIndent = validBody.replace("Tests pass.", ["    ```", "    code", "Tests pass."].join("\n"));
  expect(validatePrBody(fourSpaceIndent)).toEqual({ ok: true });

  const indentedCloser = validBody.replace(
    "## Rule conflict\n\nNone.",
    ["```md", "  ## Rule conflict", "", "  None.", "  ```"].join("\n"),
  );
  expect(validatePrBody(indentedCloser)).toEqual({ ok: false, missing: ["Rule conflict"] });
});

test("parses heading boundaries, trailing whitespace, and tab-separated closing hashes", () => {
  expect(validatePrBody(validBody.replace("## Summary", "## Summary\t"))).toEqual({ ok: true });
  expect(validatePrBody(validBody.replace("## Summary", "## Summary\t###"))).toEqual({ ok: true });
  expect(validatePrBody(validBody.replace("## Summary", "## Summary ###"))).toEqual({ ok: true });
  expect(validatePrBody(validBody.replace("## Summary", "## Summary ###\t"))).toEqual({ ok: true });

  const levelOneBoundary = validBody.replace("Tests pass.", ["# Top", "", "Tests pass."].join("\n"));
  expect(validatePrBody(levelOneBoundary)).toEqual({ ok: false, missing: ["Evidence"] });

  const levelZeroLikeLine = validBody.replace("Tests pass.", [" \tNote", "", "Tests pass."].join("\n"));
  expect(validatePrBody(levelZeroLikeLine)).toEqual({ ok: true });

  expect(validatePrBody(validBody.replace("Changes the thing.", "##"))).toEqual({
    ok: false,
    missing: ["Summary"],
  });
  expect(validatePrBody(validBody.replace("Tests pass.", "#"))).toEqual({
    ok: false,
    missing: ["Evidence"],
  });

  const subheadingOnlySummary = validBody.replace("Changes the thing.", ["### Child", "", "Child text."].join("\n"));
  expect(validatePrBody(subheadingOnlySummary)).toEqual({ ok: true });
});

test("closes fences only on actual closing lines and preserves fenced-only content", () => {
  const fenceWithPlainLine = validBody.replace(
    "## Rule conflict\n\nNone.",
    ["```md", "code", "## Rule conflict", "", "None.", "```"].join("\n"),
  );
  expect(validatePrBody(fenceWithPlainLine)).toEqual({ ok: false, missing: ["Rule conflict"] });

  const trailingTabClose = validBody.replace(
    "## Rule conflict\n\nNone.",
    ["~~~~", "## Rule conflict", "", "None.", "~~~~\t", "", "## Rule conflict", "", "None."].join("\n"),
  );
  expect(validatePrBody(trailingTabClose)).toEqual({ ok: true });

  const fencedOnlyEvidence = validBody
    .replace("Tests pass.", ["```", "```"].join("\n"))
    .replace("## Rule conflict\n\nNone.", "## Rule conflict\nNone.");
  expect(validatePrBody(fencedOnlyEvidence)).toEqual({ ok: true });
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

test("handles HTML comments line-wise without stripping delimiters inside fences", () => {
  expect(validatePrBody(`<!--\n${validBody}`)).toEqual({ ok: false, missing: [...allSections] });
  expect(validatePrBody(validBody.replace("Tests pass.", "<!-- hidden -->"))).toEqual({
    ok: false,
    missing: ["Evidence"],
  });
  expect(validatePrBody(validBody.replace("Tests pass.", ["<!--", "hidden", "-->", "Tests pass."].join("\n")))).toEqual(
    {
      ok: true,
    },
  );
  expect(validatePrBody(validBody.replace("## Evidence", "<!-- note -->\n## Evidence"))).toEqual({ ok: true });
  expect(validatePrBody(validBody.replace("## Summary", "<!-- note -->## Summary"))).toEqual({ ok: true });

  const fencedCommentLike = validBody
    .replace("Tests pass.", ["```html", "<!--", "```", "Tests pass."].join("\n"))
    .replace("None.", ["```html", "-->", "```", "None."].join("\n"));
  expect(validatePrBody(fencedCommentLike)).toEqual({ ok: true });

  const commentedFence = validBody.replace(
    "## Rule conflict\n\nNone.",
    ["<!--", "```", "-->", "## Rule conflict", "", "None."].join("\n"),
  );
  expect(validatePrBody(commentedFence)).toEqual({ ok: true });

  const multilineCommentClosedHeading = validBody.replace("## Summary", ["<!--", "-->## Summary"].join("\n"));
  expect(validatePrBody(multilineCommentClosedHeading)).toEqual({ ok: true });

  expect(validatePrBody(validBody.replace("## Evidence", "<!-->## Evidence"))).toEqual({
    ok: false,
    missing: ["Evidence", "Merge Danger", "Rule conflict"],
  });
  expect(validatePrBody(validBody.replace("## Evidence", "<!--->## Evidence"))).toEqual({
    ok: false,
    missing: ["Evidence", "Merge Danger", "Rule conflict"],
  });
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
  expect(() => prBodyFromEvent({ GITHUB_EVENT_NAME: "pull_request" })).toThrow("GITHUB_EVENT_PATH is missing");
  expect(() => prBodyFromEvent({ GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: "" })).toThrow(
    "GITHUB_EVENT_PATH is missing",
  );
  expect(() =>
    prBodyFromEvent({
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: join(tmpdir(), `superman-missing-event-${process.pid}-${Date.now()}.json`),
    }),
  ).toThrow();
});

test("bodySections gives every section of a title with its text as shown, as written, and whether another follows", () => {
  const body = [
    "## Evidence",
    "One <!-- hidden --> run.",
    "### Detail",
    "```md",
    "## Evidence",
    "```",
    "# Evidence",
    "<!--",
    "## Evidence",
    "-->",
    "##  evidence ##",
    "Last.",
  ].join("\r\n");
  expect(bodySections(body, "Evidence")).toEqual([
    {
      visible: ["One  run.", "### Detail", "```md", "## Evidence", "```"],
      written: ["One <!-- hidden --> run.", "### Detail", "```md", "## Evidence", "```"],
      followed: true,
    },
    { visible: ["Last."], written: ["Last."], followed: false },
  ]);
  expect(bodySections(body, "Summary")).toEqual([]);
});
