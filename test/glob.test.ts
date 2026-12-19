import { describe, expect, test } from "vitest";

import { branchMatches, compileTicketBranch, matchesAny, parseTicketBranch } from "../src/glob.ts";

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

  test("a decomposed pattern matches its path in either Unicode form", () => {
    expect(matchesAny(["cafe\u0301/**"], "caf\u00e9/rule.ts")).toBe(true);
    expect(matchesAny(["cafe\u0301/**"], "cafe\u0301/rule.ts")).toBe(true);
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

describe("compileTicketBranch and parseTicketBranch", () => {
  test("compileTicketBranch compiles forward and reversed templates and rejects missing or duplicate placeholders", () => {
    const forward = compileTicketBranch("ticket/{slug}-{nn}");
    expect(forward).toEqual({
      pattern: /^ticket\/([A-Za-z0-9._-]+)-(\d+)$/u,
      slugGroup: 1,
      nnGroup: 2,
    });

    const reversed = compileTicketBranch("work/{nn}-{slug}");
    expect(reversed).toEqual({
      pattern: /^work\/(\d+)-([A-Za-z0-9._-]+)$/u,
      slugGroup: 2,
      nnGroup: 1,
    });

    for (const invalid of [
      "ticket/{nn}",
      "ticket/{slug}",
      "ticket/literal",
      "ticket/{slug}/{slug}-{nn}",
      "ticket/{nn}/{slug}-{nn}",
      "ticket/{nn}-{nn}",
      "ticket/{slug}-{slug}",
    ]) {
      expect(compileTicketBranch(invalid), invalid).toBeUndefined();
    }
  });

  test("parseTicketBranch extracts valid positive safe-integer tickets and rejects invalid refs", () => {
    const forward = { pattern: /^ticket\/([A-Za-z0-9._-]+)-(\d+)$/u, slugGroup: 1, nnGroup: 2 };
    expect(parseTicketBranch(forward, "ticket/superman-v0-01")).toEqual({ slug: "superman-v0", number: 1 });
    expect(parseTicketBranch(forward, "ticket/superman-v0-08")).toEqual({ slug: "superman-v0", number: 8 });
    expect(parseTicketBranch(forward, "ticket/superman-v0-00")).toBeUndefined();
    expect(parseTicketBranch(forward, "ticket/superman-v0-9007199254740991")).toEqual({
      slug: "superman-v0",
      number: Number.MAX_SAFE_INTEGER,
    });
    expect(parseTicketBranch(forward, "ticket/superman-v0-9007199254740992")).toBeUndefined();
    expect(parseTicketBranch(forward, "spec/superman-v0")).toBeUndefined();

    const reversed = { pattern: /^work\/(\d+)-([A-Za-z0-9._-]+)$/u, slugGroup: 2, nnGroup: 1 };
    expect(parseTicketBranch(reversed, "work/03-demo")).toEqual({ slug: "demo", number: 3 });
  });

  test("a parenthesis in a ticket template is literal, so the placeholders keep their group numbers", () => {
    const compiled = compileTicketBranch("fix(x)/{slug}-{nn}");
    expect(compiled).toEqual({ pattern: /^fix\(x\)\/([A-Za-z0-9._-]+)-(\d+)$/u, slugGroup: 1, nnGroup: 2 });
    expect(compiled && parseTicketBranch(compiled, "fix(x)/demo-03")).toEqual({ slug: "demo", number: 3 });
  });
});
