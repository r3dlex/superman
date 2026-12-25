import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import {
  bodySections,
  hasVersionBumpDeclarationCandidate,
  parseReviewVersionBumpDeclaration,
  parseVersionBumpDeclaration,
  prBodyFromEvent,
  validatePrBody,
} from "../src/prBody.ts";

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

test("parseVersionBumpDeclaration parses valid major, minor, patch, and none declarations and binds digest to class and rationale", () => {
  const seenDigests = new Set<string>();
  for (const bumpClass of ["major", "minor", "patch", "none"] as const) {
    const body = `Ticket: .scratch/demo/issues/01-feature.md\nVersion-Bump: ${bumpClass}\nRationale: Applies ${bumpClass} step.\n\n${validBody}`;
    expect(hasVersionBumpDeclarationCandidate(body)).toBe(true);
    const parsed = parseVersionBumpDeclaration(body);
    expect(parsed.ok, bumpClass).toBe(true);
    if (!parsed.ok) continue;
    expect(parsed.declaration.bumpClass).toBe(bumpClass);
    expect(parsed.declaration.rationale).toBe(`Applies ${bumpClass} step.`);
    expect(parsed.declaration.declarationDigest).toMatch(/^[a-f0-9]{64}$/u);
    seenDigests.add(parsed.declaration.declarationDigest);

    const crlf = parseVersionBumpDeclaration(body.replaceAll("\n", "\r\n"));
    expect(crlf).toEqual(parsed);

    const spaced = parseVersionBumpDeclaration(
      `Version-Bump: \t${bumpClass}   \nRationale:\t  Applies ${bumpClass} step.   \n\n${validBody}`,
    );
    expect(spaced).toEqual(parsed);
  }
  expect(seenDigests.size).toBe(4);

  const editedRationale = parseVersionBumpDeclaration(
    `Version-Bump: minor\nRationale: Different rationale text.\n\n${validBody}`,
  );
  const originalMinor = parseVersionBumpDeclaration(
    `Version-Bump: minor\nRationale: Applies minor step.\n\n${validBody}`,
  );
  expect(editedRationale.ok && originalMinor.ok).toBe(true);
  if (editedRationale.ok && originalMinor.ok) {
    expect(editedRationale.declaration.declarationDigest).not.toBe(originalMinor.declaration.declarationDigest);
  }
});

test("parseVersionBumpDeclaration ignores fenced examples, HTML comments, and mid-sentence prose mentions", () => {
  expect(hasVersionBumpDeclarationCandidate(validBody)).toBe(false);
  const bodyWithExamples = [
    "Ticket: .scratch/demo/issues/81-bump.md",
    "Version-Bump: none",
    "Rationale: Internal gate protocol change with zero version bump on this PR.",
    "",
    "<!--",
    "Version-Bump: major",
    "Rationale: Commented out.",
    "-->",
    "",
    "## Summary",
    "",
    "Version-Bump protocol overview.",
    "Enforces the Version-Bump: declaration in CI and merge-ready.",
    "- `Version-Bump:` grammar requires exact two-line format.",
    "- `Version-Bump: none`",
    "  - `Version-Bump: none`",
    "-  `Version-Bump: minor`",
    "10. `Version-Bump: patch`",
    "2) `Version-Bump`",
    "* `Version-Bump:`",
    "+ `Version-Bump:`",
    "1. **Version-Bump:** enforced strict SemVer mapping across all PR kinds.",
    "  - **Version-Bump:** multi word prose in indented bullet.",
    "10. **Version-Bump:** multi word prose in two-digit ordered list.",
    "",
    "```text",
    "Version-Bump: minor",
    "Rationale: Example inside fenced block.",
    "```",
    "",
    "~~~markdown",
    "Version-Bump: patch",
    "Rationale: Example inside tilde fence.",
    "~~~",
    "",
    "## Agent's choices for review",
    "",
    "- Choice 1. Rationale: Keeps strict grammar.",
    "- `Version-Bump:` declaration parsed outside fences.",
    "1. **Version-Bump:** none",
    "Version-Bump: minor",
    "Rationale: Discussed inside Agent's choices for review.",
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

  const parsed = parseVersionBumpDeclaration(bodyWithExamples);
  expect(parsed.ok).toBe(true);
  if (parsed.ok) {
    expect(parsed.declaration.bumpClass).toBe("none");
    expect(parsed.declaration.rationale).toBe("Internal gate protocol change with zero version bump on this PR.");
  }

  const fenceAfterRationale = [
    "Version-Bump: minor",
    "Rationale: Valid adjacent rationale.",
    "```",
    "code",
    "```",
    "Rationale: Unrelated line after fenced block.",
    "",
    validBody,
  ].join("\n");
  expect(parseVersionBumpDeclaration(fenceAfterRationale).ok).toBe(true);

  const midLineRationaleProse = [
    "Version-Bump: patch",
    "Rationale: Valid rationale.",
    "Note on Rationale: explained further in prose.",
    "",
    validBody,
  ].join("\n");
  expect(parseVersionBumpDeclaration(midLineRationaleProse).ok).toBe(true);

  const bareCrValid = `Version-Bump: minor\rRationale: Bare carriage return line break.\r\r${validBody.replaceAll("\n", "\r")}`;
  const bareCrParsed = parseVersionBumpDeclaration(bareCrValid);
  expect(bareCrParsed.ok).toBe(true);
  if (bareCrParsed.ok) {
    expect(bareCrParsed.declaration.bumpClass).toBe("minor");
    expect(bareCrParsed.declaration.rationale).toBe("Bare carriage return line break.");
  }

  const levelOneChoicesHeading = `# Agent's choices for review\n\nVersion-Bump: minor\nRationale: Valid after level-1 heading.\n\n${validBody}\n1. **Version-Bump:** prose bullet at EOF`;
  expect(parseVersionBumpDeclaration(levelOneChoicesHeading).ok).toBe(true);

  const upperChoicesHeading = [
    "```text",
    "first fence",
    "```",
    "```text",
    "second fence",
    "```",
    validBody.replace(
      "## Agent's choices for review\n\nnone",
      "## AGENT'S CHOICES FOR REVIEW\n\nVersion-Bump: major\nRationale: Quoted.",
    ),
  ]
    .join("\n")
    .replace(
      "## Evidence\n\nTests pass.",
      "## Evidence\nVersion-Bump: none\nRationale: Actual declaration right after choices.\n\nTests pass.",
    );
  expect(parseVersionBumpDeclaration(upperChoicesHeading).ok).toBe(true);
});

test("parseReviewVersionBumpDeclaration ignores fenced examples and quoted choices while parsing explicit declarations", () => {
  expect(parseReviewVersionBumpDeclaration("LGTM!\n\n```text\nVersion-Bump: major\n```\n")).toBeUndefined();
  expect(
    parseReviewVersionBumpDeclaration(
      "Approved.\n\n## Agent's choices for review\n\nVersion-Bump: none\nRationale: Quoted.\n",
    ),
  ).toBeUndefined();
  const validReviewDecl = parseReviewVersionBumpDeclaration(
    "Approved.\n\nVersion-Bump: patch\nRationale: Confirmed patch scope.\n",
  );
  expect(validReviewDecl?.ok).toBe(true);
  const dupReviewDecl = parseReviewVersionBumpDeclaration(
    "Version-Bump: patch\nRationale: First.\n\nVersion-Bump: minor\nRationale: Second.\n",
  );
  expect(dupReviewDecl?.ok).toBe(false);
});

test.each<[string, string, string]>([
  ["missing declaration", validBody, "missing required Version-Bump"],
  [
    "duplicate declarations with same class",
    `Version-Bump: none\nRationale: First.\n\nVersion-Bump: none\nRationale: Second.\n\n${validBody}`,
    "duplicate Version-Bump",
  ],
  [
    "duplicate declarations with different classes",
    `Version-Bump: minor\nRationale: First.\n\nversion-bump: patch\nRationale: Second.\n\n${validBody}`,
    "duplicate Version-Bump",
  ],
  ["lowercase header", `version-bump: minor\nRationale: Lowercase.\n\n${validBody}`, "exact"],
  ["bold markdown header", `**Version-Bump:** minor\nRationale: Bold.\n\n${validBody}`, "exact"],
  ["underscore markdown header", `__Version-Bump__: minor\nRationale: Underscore.\n\n${validBody}`, "exact"],
  ["standalone backtick header", `\`Version-Bump\`: minor\nRationale: Backtick.\n\n${validBody}`, "exact"],
  ["spaces before colon", `Version-Bump  : minor\nRationale: Spaces before colon.\n\n${validBody}`, "exact"],
  ["bulleted header", `- Version-Bump: minor\nRationale: Bullet.\n\n${validBody}`, "exact"],
  ["bulleted header without colon", `- Version-Bump\nRationale: Bullet without colon.\n\n${validBody}`, "exact"],
  ["bulleted header with trailing spaces and no Rationale", `- Version-Bump: minor   \n\n${validBody}`, "exact"],
  ["unclosed backtick list declaration", `- \`Version-Bump: minor\nRationale: Unclosed.\n\n${validBody}`, "exact"],
  [
    "non-backticked list item with later backticked token",
    `Version-Bump: none\nRationale: Valid.\n\n- Version-Bump: minor - \`Version-Bump\`\nRationale: Duplicate.\n\n${validBody}`,
    "duplicate Version-Bump",
  ],
  [
    "valid declaration plus multi-word bullet with adjacent Rationale",
    `Version-Bump: none\nRationale: Valid.\n\n- Version-Bump: minor step\nRationale: Duplicate bullet.\n\n${validBody}`,
    "duplicate Version-Bump",
  ],
  [
    "duplicate declaration after Agent's choices for review section",
    `Version-Bump: none\nRationale: Valid.\n\n${validBody}\n\nVersion-Bump: patch\nRationale: Trailing duplicate.`,
    "duplicate Version-Bump",
  ],
  ["ordered dot list header", `1. Version-Bump: minor\nRationale: Ordered.\n\n${validBody}`, "exact"],
  ["two-digit ordered bold list without Rationale", `10. **Version-Bump:** minor\n\n${validBody}`, "exact"],
  ["ordered paren list header", `2) Version-Bump: patch\nRationale: Ordered.\n\n${validBody}`, "exact"],
  ["h2 heading declaration", `## Version-Bump: minor\nRationale: Heading.\n\n${validBody}`, "exact"],
  ["tight heading declaration", `##Version-Bump: minor\nRationale: Tight heading.\n\n${validBody}`, "exact"],
  ["wide heading declaration", `##  Version-Bump: minor\nRationale: Wide heading.\n\n${validBody}`, "exact"],
  ["h3 heading declaration", `### Version-Bump: minor\nRationale: Heading.\n\n${validBody}`, "exact"],
  ["quoted header", `> Version-Bump: minor\nRationale: Quoted.\n\n${validBody}`, "exact"],
  ["nested quote and bullet header", `> - Version-Bump: minor\nRationale: Nested.\n\n${validBody}`, "exact"],
  ["indented header", `  Version-Bump: minor\nRationale: Indented.\n\n${validBody}`, "exact"],
  ["header without colon", `Version-Bump\nRationale: Missing colon.\n\n${validBody}`, "exact"],
  ["empty class", `Version-Bump:   \nRationale: Empty class.\n\n${validBody}`, 'invalid Version-Bump class "(empty)"'],
  [
    "fenced block between Version-Bump and Rationale",
    `Version-Bump: minor\n\`\`\`\ncode\n\`\`\`\nRationale: Sneaky non-adjacent rationale.\n\n${validBody}`,
    "followed immediately",
  ],
  [
    "bare CR smuggled extra line",
    `Version-Bump: minor\rSneaky: extra\nRationale: Smuggled.\n\n${validBody}`,
    "followed immediately",
  ],
  [
    "null control char in Rationale",
    `Version-Bump: minor\nRationale: Bad\u0000char.\n\n${validBody}`,
    "control characters",
  ],
  [
    "ansi escape control char in Rationale",
    `Version-Bump: minor\nRationale: Bad\u001b[31mchar.\n\n${validBody}`,
    "control characters",
  ],
  [
    "internal tab control char in Rationale",
    `Version-Bump: minor\nRationale: Bad\tchar.\n\n${validBody}`,
    "control characters",
  ],
  ["uppercase class", `Version-Bump: MINOR\nRationale: Uppercase class.\n\n${validBody}`, "invalid Version-Bump class"],
  [
    "unknown class",
    `Version-Bump: prerelease\nRationale: Unsupported class.\n\n${validBody}`,
    "invalid Version-Bump class",
  ],
  [
    "multiple classes on line",
    `Version-Bump: minor patch\nRationale: Two classes.\n\n${validBody}`,
    "invalid Version-Bump class",
  ],
  [
    "inline rationale without Rationale line",
    `Version-Bump: minor - inline text\n\n${validBody}`,
    "invalid Version-Bump class",
  ],
  ["missing Rationale line", `Version-Bump: minor\n\n${validBody}`, "Rationale:"],
  ["Version-Bump at end of body", `${validBody}\nVersion-Bump: none`, "Rationale:"],
  [
    "blank line before Rationale",
    `Version-Bump: minor\n\nRationale: Separated by blank line.\n\n${validBody}`,
    "Rationale:",
  ],
  ["lowercase rationale label", `Version-Bump: minor\nrationale: Lowercase label.\n\n${validBody}`, "Rationale:"],
  ["bold rationale label", `Version-Bump: minor\n**Rationale:** Bold label.\n\n${validBody}`, "Rationale:"],
  ["empty Rationale text", `Version-Bump: minor\nRationale:   \t  \n\n${validBody}`, "non-empty"],
  [
    "duplicate Rationale line",
    `Version-Bump: minor\nRationale: First reason.\nRationale: Second reason.\n\n${validBody}`,
    "duplicate Rationale",
  ],
  [
    "indented duplicate Rationale line",
    `Version-Bump: minor\nRationale: First reason.\n  Rationale: Extra.\n\n${validBody}`,
    "duplicate Rationale",
  ],
  [
    "two-digit ordered duplicate Rationale line",
    `Version-Bump: minor\nRationale: First reason.\n10.  Rationale: Extra.\n\n${validBody}`,
    "duplicate Rationale",
  ],
  [
    "paren ordered duplicate Rationale line",
    `Version-Bump: minor\nRationale: First reason.\n2) Rationale: Extra.\n\n${validBody}`,
    "duplicate Rationale",
  ],
  [
    "nested quote bullet duplicate Rationale line",
    `Version-Bump: minor\nRationale: First reason.\n> - Rationale: Extra.\n\n${validBody}`,
    "duplicate Rationale",
  ],
  [
    "tight heading duplicate Rationale line",
    `Version-Bump: minor\nRationale: First reason.\n#Rationale: Extra.\n\n${validBody}`,
    "duplicate Rationale",
  ],
  [
    "markdown wrapped duplicate Rationale line",
    `Version-Bump: minor\nRationale: First reason.\n**Rationale**: Extra.\n\n${validBody}`,
    "duplicate Rationale",
  ],
  [
    "underscore wrapped duplicate Rationale line",
    `Version-Bump: minor\nRationale: First reason.\n__Rationale__: Extra.\n\n${validBody}`,
    "duplicate Rationale",
  ],
  [
    "backtick wrapped duplicate Rationale line",
    `Version-Bump: minor\nRationale: First reason.\n\`Rationale\`: Extra.\n\n${validBody}`,
    "duplicate Rationale",
  ],
  [
    "spaced colon duplicate Rationale line",
    `Version-Bump: minor\nRationale: First reason.\nRationale  : Extra.\n\n${validBody}`,
    "duplicate Rationale",
  ],
])("parseVersionBumpDeclaration fails closed on %s", (_label, body, expectedSubstring) => {
  const result = parseVersionBumpDeclaration(body);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.reason).toContain(expectedSubstring);
});
