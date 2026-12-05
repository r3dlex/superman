import { describe, expect, test } from "vitest";

import { unifiedDiff } from "../src/diff.ts";

describe("unifiedDiff", () => {
  test("identical before/after is an empty diff", () => {
    expect(unifiedDiff("f", "a\nb", "a\nb")).toBe("");
  });

  test("a one-line change with no shared edges has a full remove/add pair", () => {
    expect(unifiedDiff("f", "a", "b")).toBe(["--- a/f", "+++ b/f", "@@ -1,1 +1,1 @@", "-a", "+b", ""].join("\n"));
  });

  test("a shared prefix is elided into the hunk header", () => {
    expect(unifiedDiff("f", "a\nb", "a\nc")).toBe(
      ["--- a/f", "+++ b/f", "@@ -2,1 +2,1 @@", " a", "-b", "+c", ""].join("\n"),
    );
  });

  test("a shared suffix is kept as context after the change", () => {
    expect(unifiedDiff("f", "a\nb\nc\nd\ne\nf", "a\nb\nx\nd\ne\nf")).toBe(
      ["--- a/f", "+++ b/f", "@@ -3,1 +3,1 @@", " a", " b", "-c", "+x", " d", " e", " f", ""].join("\n"),
    );
  });

  test("a long shared prefix shows only the trailing three context lines", () => {
    expect(unifiedDiff("f", "a\nb\nc\nd\ne\nf", "a\nb\nc\nd\ne\nx")).toBe(
      ["--- a/f", "+++ b/f", "@@ -6,1 +6,1 @@", " c", " d", " e", "-f", "+x", ""].join("\n"),
    );
  });

  test("long shared prefix and suffix both render bounded context", () => {
    expect(unifiedDiff("f", "a\nb\nc\nd\ne\nf\ng\nh", "a\nb\nc\nd\ne\nx\ng\nh")).toBe(
      ["--- a/f", "+++ b/f", "@@ -6,1 +6,1 @@", " c", " d", " e", "-f", "+x", " g", " h", ""].join("\n"),
    );
  });

  test("an added block changes the removed/added counts asymmetrically", () => {
    expect(unifiedDiff("f", "a\nb\nc", "a\nx\ny\nc")).toBe(
      ["--- a/f", "+++ b/f", "@@ -2,1 +2,2 @@", " a", "-b", "+x", "+y", " c", ""].join("\n"),
    );
  });

  test("a deletion with no addition has an empty added side", () => {
    expect(unifiedDiff("f", "a\nb\nc", "a\nc")).toBe(
      ["--- a/f", "+++ b/f", "@@ -2,1 +2,0 @@", " a", "-b", " c", ""].join("\n"),
    );
  });

  test("an insertion into the middle expands only the added side", () => {
    expect(unifiedDiff("f", "a\nc", "a\nb\nc")).toBe(
      ["--- a/f", "+++ b/f", "@@ -2,0 +2,1 @@", " a", "+b", " c", ""].join("\n"),
    );
  });

  test("an insertion that shifts the shared suffix keeps the boundary honest", () => {
    expect(unifiedDiff("f", "a\nb", "a\na\nb")).toBe(
      ["--- a/f", "+++ b/f", "@@ -2,0 +2,1 @@", " a", "+a", " b", ""].join("\n"),
    );
  });

  test("a deletion that shifts the shared suffix keeps the boundary honest", () => {
    expect(unifiedDiff("f", "a\na\nb", "a\nb")).toBe(
      ["--- a/f", "+++ b/f", "@@ -2,1 +2,0 @@", " a", "-a", " b", ""].join("\n"),
    );
  });

  test("a long shared suffix renders only the trailing three context lines", () => {
    expect(unifiedDiff("f", "x\ns1\ns2\ns3\ns4\ns5", "y\ns1\ns2\ns3\ns4\ns5")).toBe(
      ["--- a/f", "+++ b/f", "@@ -1,1 +1,1 @@", "-x", "+y", " s1", " s2", " s3", ""].join("\n"),
    );
  });

  test("appending or removing lines at the end handles asymmetric lengths", () => {
    expect(unifiedDiff("f", "a", "a\nb")).toBe(["--- a/f", "+++ b/f", "@@ -2,0 +2,1 @@", " a", "+b", ""].join("\n"));
    expect(unifiedDiff("f", "a\nb", "a")).toBe(["--- a/f", "+++ b/f", "@@ -2,1 +2,0 @@", " a", "-b", ""].join("\n"));
  });

  test("prepending or removing lines at the start handles asymmetric lengths", () => {
    expect(unifiedDiff("f", "b", "a\nb")).toBe(["--- a/f", "+++ b/f", "@@ -1,0 +1,1 @@", "+a", " b", ""].join("\n"));
    expect(unifiedDiff("f", "a\nb", "b")).toBe(["--- a/f", "+++ b/f", "@@ -1,1 +1,0 @@", "-a", " b", ""].join("\n"));
  });
});
