import { describe, expect, test } from "vitest";

import { branchMatches, matchesAny } from "../src/glob.ts";

describe("matchesAny", () => {
  test("a basename pattern matches a file at any depth", () => {
    expect(matchesAny(["*.ts"], "src/a.ts")).toBe(true);
    expect(matchesAny(["*.ts"], "src/nested/deep/b.ts")).toBe(true);
  });

  test("a basename pattern does not match a different extension", () => {
    expect(matchesAny(["*.ts"], "src/a.js")).toBe(false);
    expect(matchesAny(["*.ts"], "src/aXts")).toBe(false);
  });

  test("a slash pattern anchors to the repository-relative path", () => {
    expect(matchesAny(["src/*"], "src/a.ts")).toBe(true);
    expect(matchesAny(["src/*"], "src/nested/a.ts")).toBe(false);
  });

  test("double star spans segments", () => {
    expect(matchesAny(["src/**"], "src/a/b/c.ts")).toBe(true);
    expect(matchesAny(["src/**"], "src/a.ts")).toBe(true);
  });

  test("double star before a slash also matches the directory itself", () => {
    expect(matchesAny(["src/**/"], "src/")).toBe(true);
    expect(matchesAny(["src/**/b"], "src/b")).toBe(true);
    expect(matchesAny(["src/**/b"], "src/x/y/b")).toBe(true);
    expect(matchesAny(["**/*.ts"], "root.ts")).toBe(true);
    expect(matchesAny(["**/*.ts"], "a/b/c.ts")).toBe(true);
    expect(matchesAny(["**/b"], "xb")).toBe(false);
  });

  test("a question mark matches exactly one character", () => {
    expect(matchesAny(["a?c"], "abc")).toBe(true);
    expect(matchesAny(["a?c"], "ac")).toBe(false);
    expect(matchesAny(["a?c"], "abbc")).toBe(false);
  });

  test("a star stays inside one segment and does not cross a slash", () => {
    expect(matchesAny(["a*b"], "aXb")).toBe(true);
    expect(matchesAny(["a*b"], "a/b")).toBe(false);
  });

  test("a double star not followed by a slash is a bare any-match", () => {
    expect(matchesAny(["a**"], "abc")).toBe(true);
    expect(matchesAny(["a**"], "a")).toBe(true);
  });

  test("a leading ./ on the path is stripped before matching", () => {
    expect(matchesAny(["src/a.ts"], "./src/a.ts")).toBe(true);
    expect(matchesAny(["ab"], "a./b")).toBe(false);
  });

  test("the basename, not the whole path, is matched for slash-free patterns", () => {
    expect(matchesAny(["c"], "a/b/c")).toBe(true);
    expect(matchesAny(["b"], "a/b/c")).toBe(false);
  });

  test("double star and single star match filenames containing newlines", () => {
    expect(matchesAny([".archgate/**"], ".archgate/a\nb.ts")).toBe(true);
    expect(matchesAny([".superman/hooks/**"], ".superman/hooks/pre\ncommit")).toBe(true);
    expect(matchesAny(["src/**/b.ts"], "src/x\ny/b.ts")).toBe(true);
    expect(matchesAny(["lefthook*"], "lefthook\n.yml")).toBe(true);
  });

  test("Unicode NFC and case-insensitive matching catch protected-path aliases", () => {
    expect(matchesAny(["caf\u00e9/**"], "cafe\u0301/rule.ts")).toBe(true);
    expect(matchesAny([".archgate/**", "CODEOWNERS"], ".ARCHGATE/a.ts", { caseInsensitive: true })).toBe(true);
    expect(matchesAny([".archgate/**", "CODEOWNERS"], "codeowners", { caseInsensitive: true })).toBe(true);
    expect(matchesAny([".archgate/**"], ".ARCHGATE/a.ts")).toBe(false);
  });
});

describe("branchMatches", () => {
  test("the ticket template accepts a slug and a number", () => {
    expect(branchMatches("ticket/{slug}-{nn}", "ticket/demo-01")).toBe(true);
    expect(branchMatches("ticket/{slug}-{nn}", "ticket/demo")).toBe(false);
    expect(branchMatches("ticket/{slug}-{nn}", "ticket/demo-xx")).toBe(false);
  });

  test("the spec template accepts a slug", () => {
    expect(branchMatches("spec/{slug}", "spec/demo")).toBe(true);
    expect(branchMatches("spec/{slug}", "spec/a/b")).toBe(false);
  });

  test("a literal template matches only its exact branch", () => {
    expect(branchMatches("chore/x", "chore/x")).toBe(true);
    expect(branchMatches("chore/x", "chore/y")).toBe(false);
  });

  test("template regex characters are escaped", () => {
    expect(branchMatches("chore.a", "chorea")).toBe(false);
    expect(branchMatches("chore.a", "chore.a")).toBe(true);
  });
});
