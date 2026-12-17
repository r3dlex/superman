import { describe, expect, test } from "vitest";
import { matchesHeadingFragment, resolveWikiLinkTarget } from "../src/wiki/links.ts";
import { allocateHeadingSlug, parseMarkdown, slugifyHeadingBase, stripInlineCodeSpans } from "../src/wiki/markdown.ts";
import { parseIsoDate, parseIsoTimestamp } from "../src/wiki/timestamp.ts";

describe("Markdown link, heading, and code-context parsing", () => {
  test("parses inline, angle-bracket, titled, escaped, and balanced-parenthesis links", () => {
    const md = [
      'See [one](  \n a.md ) and [two](<dir/file\\>space.md> "Title \\"q\\"") and [tab](t.md\t"T")',
      "and [parens](path(1)\\(2\\).md\n'Single'\n)[adj](adj.md) and [titled](b.md (Paren Title)) and [br](c[)[after-br](after-br.md) and [empty](  )[after](after.md).",
    ].join("\n");
    const parsed = parseMarkdown(md, 5);
    expect(parsed.links).toEqual([
      { kind: "inline", rawTarget: "a.md", label: "one", line: 5 },
      { kind: "inline", rawTarget: "dir/file>space.md", label: "two", line: 6 },
      { kind: "inline", rawTarget: "t.md", label: "tab", line: 6 },
      { kind: "inline", rawTarget: "path(1)(2).md", label: "parens", line: 7 },
      { kind: "inline", rawTarget: "adj.md", label: "adj", line: 9 },
      { kind: "inline", rawTarget: "b.md", label: "titled", line: 9 },
      { kind: "inline", rawTarget: "c[", label: "br", line: 9 },
      { kind: "inline", rawTarget: "after-br.md", label: "after-br", line: 9 },
      { kind: "inline", rawTarget: "", label: "empty", line: 9 },
      { kind: "inline", rawTarget: "after.md", label: "after", line: 9 },
    ]);
  });

  test("ignores malformed inline link destinations and titles", () => {
    const md = [
      "([unclosed)",
      "[unclosed angle](<a.md)",
      "[nested angle](<a<b.md>)",
      "[newline angle](<a\nb.md>)",
      '[unbalanced paren](a(1.md "t")',
      "[eof dest](   ",
      '[unterminated title](a.md "nope)',
      "[junk after dest](a.md foo_f)",
      "[missing close](a.md 'ok'",
      "a[(b.md)",
      "[outer [inner](inner.md)",
      "[x(not-link.md)",
      "",
      "!x](not-img.md)",
      "[label][unknown-ref]",
      "[not-ref] def]",
      "[valid `tick](ok.md)",
      "",
      "[def][",
      "",
      "[unclosed",
      "",
      "[def]: def.md",
      "[unclosed]: u.md",
      "[a]: a.md",
    ].join("\n");
    const parsed = parseMarkdown(md, 1);
    expect(parsed.definitions.get("a")).toBe("a.md");
    expect(parsed.links).toEqual([
      { kind: "inline", rawTarget: "inner.md", label: "inner", line: 12 },
      { kind: "inline", rawTarget: "ok.md", label: "valid `tick", line: 18 },
    ]);
  });

  test("parses full, collapsed, and shortcut reference links with first-definition-wins normalization", () => {
    const md = [
      "Read [Full Label][REF  One][after](after.md), [Collapsed][], [Shortcut], [Esc\\]Ref][esc\\]ref], [Shortcut](override.md), [Shortcut](bad and [Shortcut][missing].",
      "",
      '[ref one]:   first.md "First Title"   ',
      "[REF ONE]: second.md",
      "[collapsed]:",
      "  collapsed.md",
      '  "Multiline [not-link](skip1.md)"  ',
      "[shortcut]: <short.md>   ",
      "[esc\\]ref]: escaped.md 'Quoted'",
      "[paren-title]: pt.md (Paren)",
      "[next-single]: ns.md",
      "  'Next [not-link](skip2.md)'  ",
      "[next-paren]: np.md",
      "  (Next [[skip3]])",
      "[after-ref-list-reset]: ok.md",
      "    [not-indented-after-ref](after-ref.md)",
    ].join("\n");
    const parsed = parseMarkdown(md, 1);
    expect(parsed.links).toEqual([
      { kind: "reference", rawTarget: "first.md", label: "Full Label", line: 1 },
      { kind: "inline", rawTarget: "after.md", label: "after", line: 1 },
      { kind: "reference", rawTarget: "collapsed.md", label: "Collapsed", line: 1 },
      { kind: "reference", rawTarget: "short.md", label: "Shortcut", line: 1 },
      { kind: "reference", rawTarget: "escaped.md", label: "Esc\\]Ref", line: 1 },
      { kind: "inline", rawTarget: "override.md", label: "Shortcut", line: 1 },
      { kind: "inline", rawTarget: "after-ref.md", label: "not-indented-after-ref", line: 16 },
    ]);
    expect(parsed.definitions.get("paren-title")).toBe("pt.md");
    expect(parsed.definitions.get("next-single")).toBe("ns.md");
    expect(parsed.definitions.get("next-paren")).toBe("np.md");
  });

  test("rejects malformed reference definitions without corrupting following prose", () => {
    const md = [
      "Para",
      "    [indented-def]: nope.md",
      "foo [inline-def]: nope.md",
      "[nested[b]: nope.md",
      "[: nope.md",
      "[ab: nope.md",
      "[no-colon] nope.md",
      "[   ]: nope.md",
      "[empty-next]:",
      "   ",
      "[bad-dest]: <unclosed",
      "[bad-paren]: foo)bar.md",
      '[no-space-title]: <a.md>"t 1"',
      '[bad-tail]: a.md "ok" trailing',
      '[bad-title]: a.md "unterminated',
      "[ok]: valid.md",
      '  "title" trailing [after](after.md)',
      "Use [ok].",
      "[eof-def]:",
    ].join("\n");
    const parsed = parseMarkdown(md, 1);
    expect(parsed.definitions.size).toBe(1);
    expect(parsed.definitions.get("ok")).toBe("valid.md");
    expect(parsed.links).toEqual([
      { kind: "inline", rawTarget: "after.md", label: "after", line: 17 },
      { kind: "reference", rawTarget: "valid.md", label: "ok", line: 18 },
    ]);
  });

  test("extracts nested images inside inline, reference, and outer image labels", () => {
    const md = [
      "![diagram](assets/arch.png)",
      "[![badge](assets/badge.svg)](target.md)",
      "[![ref-badge][pic]][ref-target]",
      "![outer ![inner](assets/inner.png)](assets/outer.png)",
      "![alt [not-a-link](ignored.md)](assets/alt.png)",
      "See [outer [v2] `]` \\] note](guide.md) and ![ref-img][pic] and ![pic].",
      "",
      "[pic]: assets/pic.png",
      "[ref-target]: ref-target.md",
    ].join("\n");
    const parsed = parseMarkdown(md, 1);
    expect(parsed.links).toEqual([
      { kind: "image", rawTarget: "assets/arch.png", label: "diagram", line: 1 },
      { kind: "image", rawTarget: "assets/badge.svg", label: "badge", line: 2 },
      { kind: "inline", rawTarget: "target.md", label: "![badge](assets/badge.svg)", line: 2 },
      { kind: "image", rawTarget: "assets/pic.png", label: "ref-badge", line: 3 },
      { kind: "reference", rawTarget: "ref-target.md", label: "![ref-badge][pic]", line: 3 },
      { kind: "image", rawTarget: "assets/inner.png", label: "inner", line: 4 },
      { kind: "image", rawTarget: "assets/outer.png", label: "outer ![inner](assets/inner.png)", line: 4 },
      { kind: "image", rawTarget: "assets/alt.png", label: "alt [not-a-link](ignored.md)", line: 5 },
      { kind: "inline", rawTarget: "guide.md", label: "outer [v2] `]` \\] note", line: 6 },
      { kind: "image", rawTarget: "assets/pic.png", label: "ref-img", line: 6 },
      { kind: "image", rawTarget: "assets/pic.png", label: "pic", line: 6 },
    ]);
  });

  test.each([
    {
      label: "inline link inside inline link",
      md: "[outer [inner](missing.md)](valid.md)",
      expected: [{ kind: "inline", rawTarget: "missing.md", label: "inner", line: 1 }],
    },
    {
      label: "inline link inside full reference link",
      md: "[outer [inner](missing.md)][ref]\n\n[ref]: valid.md",
      expected: [
        { kind: "inline", rawTarget: "missing.md", label: "inner", line: 1 },
        { kind: "reference", rawTarget: "valid.md", label: "ref", line: 1 },
      ],
    },
    {
      label: "reference link inside inline link",
      md: "[outer [inner][r1]](valid.md)\n\n[r1]: missing.md",
      expected: [{ kind: "reference", rawTarget: "missing.md", label: "inner", line: 1 }],
    },
    {
      label: "wikilink inside inline link",
      md: "[outer [[missing/page]]](valid.md)",
      expected: [{ kind: "wikilink", rawTarget: "missing/page", label: "missing/page", line: 1 }],
    },
    {
      label: "image plus nested link inside link",
      md: "[![badge](badge.svg) [inner](missing.md)](valid.md)",
      expected: [
        { kind: "image", rawTarget: "badge.svg", label: "badge", line: 1 },
        { kind: "inline", rawTarget: "missing.md", label: "inner", line: 1 },
      ],
    },
  ])("gives innermost link precedence for $label", ({ md, expected }) => {
    expect(parseMarkdown(md, 1).links).toEqual(expected);
  });

  test("ignores backslash-escaped links, images, and wikilinks while keeping escaped-bang inline links", () => {
    const md = [
      "Escaped \\[not a link](missing.md), !\\[not image](missing.png), and \\![after bang](after-bang.md)",
      "and escaped \\[[not/wiki]] plus real [ok](ok.md) and \\a and trailing \\",
    ].join("\n");
    const parsed = parseMarkdown(md, 1);
    expect(parsed.links).toEqual([
      { kind: "inline", rawTarget: "after-bang.md", label: "after bang", line: 1 },
      { kind: "inline", rawTarget: "ok.md", label: "ok", line: 2 },
    ]);
  });

  test("tracks offset line numbers for valid wikilinks adjacent to inline links", () => {
    const md = ["First line", "Second line", "[[exact/id`]][after](after.md) `", "[[second/id]]"].join("\n");
    expect(parseMarkdown(md, 10).links).toEqual([
      { kind: "wikilink", rawTarget: "exact/id`", label: "exact/id`", line: 12 },
      { kind: "inline", rawTarget: "after.md", label: "after", line: 12 },
      { kind: "wikilink", rawTarget: "second/id", label: "second/id", line: 13 },
    ]);
  });

  test("ignores multiline, nested-bracket, and unclosed wikilinks", () => {
    const md = ["[[bad\nmultiline]] and [[bad[inner]]] and [[unclosed", "]]", "[[never-closed"].join("\n");
    expect(parseMarkdown(md, 1).links).toEqual([]);
  });

  test("strips inline code spans while preserving escaped and unclosed backticks", () => {
    expect(stripInlineCodeSpans("a `PR #42` \\`kept` ``PR #99`` ```unclosed")).toBe("a  \\`kept`  ```unclosed");
  });

  test("treats leading four-space block at document start as indented code", () => {
    const parsed = parseMarkdown("    [top-code](skip.md)\n  \n    [still-code](skip2.md)\n[live](live.md)", 1);
    expect(parsed.links).toEqual([{ kind: "inline", rawTarget: "live.md", label: "live", line: 4 }]);
  });

  test("ignores links inside inline code spans and parses links after unclosed backticks", () => {
    const md =
      "Inline `[fake](missing.md)` and ``[fake-dbl](missing.md)`` and `` ` [fake2](missing2.md) ` `` and ```[live](live.md) ``";
    expect(parseMarkdown(md, 1).links).toEqual([{ kind: "inline", rawTarget: "live.md", label: "live", line: 1 }]);
  });

  test("ignores links and headings inside backtick and tilde fenced code blocks", () => {
    const md = [
      "~~strike~~ [tilde-live](tilde-live.md)",
      "",
      "foo ```",
      "```not-a-fence`inline [live-info](info.md)",
      "```markdown",
      "# Fake Heading",
      "foo ```",
      "[fenced-after-mid-ticks](missing.md)",
      "    ```",
      "```trailing",
      "[still-fenced-after-info](missing-info.md)",
      "``` trailing",
      "~~~",
      "``",
      "[fenced](missing.md)",
      "```",
      "    [after-fence](after-fence.md)",
      "",
      "~~~~info`with-tick",
      "[tilde-fenced](missing.md)",
      "~~~",
      "[still-in-four-tildes](missing2.md)",
      "~~~~  ",
    ].join("\n");
    const parsed = parseMarkdown(md, 1);
    expect(parsed.headings).toEqual([]);
    expect(parsed.links).toEqual([
      { kind: "inline", rawTarget: "tilde-live.md", label: "tilde-live", line: 1 },
      { kind: "inline", rawTarget: "info.md", label: "live-info", line: 4 },
      { kind: "inline", rawTarget: "after-fence.md", label: "after-fence", line: 17 },
    ]);
  });

  test("ignores links inside blockquote fences and closes fence when blockquote ends", () => {
    const md = [
      "a > ```",
      "> [after-mid-gt](mid-gt.md)",
      "> ```ts",
      "> [quoted-fence](missing.md)",
      ">",
      "> [still-quoted-fence](missing2.md)",
      "> ```",
      "> [live-quoted](live-q.md)",
      "",
      "> ~~~md",
      "> [unclosed-quoted](missing3.md)",
      "[after-blockquote-exit](after-bq.md)",
      "> [new-blockquote](new-bq.md)",
    ].join("\n");
    expect(parseMarkdown(md, 1).links).toEqual([
      { kind: "inline", rawTarget: "mid-gt.md", label: "after-mid-gt", line: 2 },
      { kind: "inline", rawTarget: "live-q.md", label: "live-quoted", line: 8 },
      { kind: "inline", rawTarget: "after-bq.md", label: "after-blockquote-exit", line: 12 },
      { kind: "inline", rawTarget: "new-bq.md", label: "new-blockquote", line: 13 },
    ]);
  });

  test("ignores links inside list-indented backtick and tilde fences across blank lines", () => {
    const md = [
      "1.  numbered item",
      "    ```ts",
      "    [list-fence](missing.md)",
      "",
      "    [list-fence-after-blank](missing2.md)",
      "    ```",
      "",
      "    [live-after-list-fence](after-lf.md)",
      "",
      "-     wide bullet",
      "      ~~~md",
      "      [wide-tilde](missing3.md)",
      "      ~~~",
      "      [live-after-wide](after-wide.md)",
      "",
      "   - indented bullet",
      "     ```",
      "     [nested-fence](missing4.md)",
      "    [less-indented-in-fence](missing5.md)",
      "    ```",
      "     [live-after-nested](after-nested.md)",
    ].join("\n");
    expect(parseMarkdown(md, 1).links).toEqual([
      { kind: "inline", rawTarget: "after-lf.md", label: "live-after-list-fence", line: 8 },
      { kind: "inline", rawTarget: "after-wide.md", label: "live-after-wide", line: 14 },
      { kind: "inline", rawTarget: "after-nested.md", label: "live-after-nested", line: 21 },
    ]);
  });

  test.each([
    { label: "list reset by one-space line", md: "- item\n one-space\n\n    [skip](skip.md)" },
    { label: "list reset by mid-line spaces", md: "- item\na  b\n\n    [skip](skip.md)" },
    { label: "list reset by top-level fence", md: "- item\n```\n```\n\n    [skip](skip.md)" },
    { label: "list reset by ATX heading", md: "- item\n## Reset ATX\n\n    [skip](skip.md)" },
    { label: "list reset by reference def", md: "- item\n[r]: r.md\n\n    [skip](skip.md)" },
    { label: "list reset by Setext heading", md: "- item\nReset Setext\n===\n\n    [skip](skip.md)" },
    { label: "non-list two-space line", md: "  two-spaces\n\n    [skip](skip.md)" },
    { label: "quoted list reset by unquoted indent", md: "> - item\n  unquoted\n\n    [skip](skip.md)" },
    { label: "alpha dot non-numbered line", md: "ab. not-numbered\n\n    [skip](skip.md)" },
    { label: "digits-x non-numbered line", md: "12x not-numbered\n\n    [skip](skip.md)" },
    { label: "mid-line dash non-bullet", md: "foo - not-bullet\n\n    [skip](skip.md)" },
    { label: "tab-indented code line", md: "\n\t[tab-code](skip.md)" },
  ])("ignores indented code block after $label", ({ md }) => {
    expect(parseMarkdown(md, 1).links).toEqual([]);
  });

  test.each([
    { label: "two-space indented line", md: "\n  [two](two.md)", expected: "two.md" },
    { label: "mid-line four spaces", md: "\nfoo    [mid](mid.md)", expected: "mid.md" },
    { label: "paragraph continuation indent", md: "Para\n    [cont](cont.md)", expected: "cont.md" },
    { label: "list continuation after blank", md: "- item\n\n    [lb](lb.md)", expected: "lb.md" },
    { label: "indented list cont after blank", md: "- item\n  cont\n\n    [lc](lc.md)", expected: "lc.md" },
    { label: "numbered list after blank", md: "12. item\n\n    [num](num.md)", expected: "num.md" },
    { label: "indented line directly after ATX", md: "## H\n    [atx](atx.md)", expected: "atx.md" },
    { label: "prose line after tab code", md: "\t[skip](skip.md)\nAfter [post](post.md).", expected: "post.md" },
    {
      label: "quoted list unquoted fence text",
      md: "> -   item\n\n      ```\n      [live](live.md)",
      expected: "live.md",
    },
    {
      label: "four-space ticks after list reset",
      md: "1.  item\nplain\n    ```\n    [live](live.md)",
      expected: "live.md",
    },
    {
      label: "under-indented ticks in wide list",
      md: "-     wide\n\n  text```\n  [live](live.md)",
      expected: "live.md",
    },
  ])("parses live link in non-code context $label", ({ md, expected }) => {
    expect(parseMarkdown(md, 1).links.map((item: { rawTarget: string }) => item.rawTarget)).toEqual([expected]);
  });

  test("extracts Setext H1 and H2 headings and parses links inside Setext headings", () => {
    const md = [
      "Prose [p1](p1.md)",
      "  Top Title [h1](h1.md)  ",
      "  =========",
      "  =========",
      "    [after-set](after-set.md)",
      "Prose [p2](p2.md)",
      "Section Sub",
      "-----------  ",
    ].join("\n");
    const parsed = parseMarkdown(md, 1);
    expect(parsed.headings).toEqual([
      { level: 1, text: "Top Title [h1](h1.md)", slug: "top-title-h1", line: 2 },
      { level: 2, text: "Section Sub", slug: "section-sub", line: 7 },
    ]);
    expect(parsed.links).toEqual([
      { kind: "inline", rawTarget: "p1.md", label: "p1", line: 1 },
      { kind: "inline", rawTarget: "h1.md", label: "h1", line: 2 },
      { kind: "inline", rawTarget: "after-set.md", label: "after-set", line: 5 },
      { kind: "inline", rawTarget: "p2.md", label: "p2", line: 6 },
    ]);
  });

  test("extracts ATX headings with Unicode, duplicates, links, and closing hashes", () => {
    const md = [
      "Prose [p3](p3.md)",
      "## Café Résumé   ",
      "## 日本語 見出し",
      "## API & CLI",
      "## API & CLI",
      "## API & CLI",
      "##  `Code` and [Link](x.md)   ###  ",
      "## Mid # Hash   ##",
      "## Tight##",
      "###",
      "#NoSpaceNotHeading",
      "foo # mid-hash",
    ].join("\n");
    const parsed = parseMarkdown(md, 1);
    expect(parsed.headings).toEqual([
      { level: 2, text: "Café Résumé", slug: "café-résumé", line: 2 },
      { level: 2, text: "日本語 見出し", slug: "日本語-見出し", line: 3 },
      { level: 2, text: "API & CLI", slug: "api--cli", line: 4 },
      { level: 2, text: "API & CLI", slug: "api--cli-1", line: 5 },
      { level: 2, text: "API & CLI", slug: "api--cli-2", line: 6 },
      { level: 2, text: "`Code` and [Link](x.md)", slug: "code-and-link", line: 7 },
      { level: 2, text: "Mid # Hash", slug: "mid--hash", line: 8 },
      { level: 2, text: "Tight##", slug: "tight", line: 9 },
      { level: 3, text: "", slug: "", line: 10 },
    ]);
    expect(parsed.links).toEqual([
      { kind: "inline", rawTarget: "p3.md", label: "p3", line: 1 },
      { kind: "inline", rawTarget: "x.md", label: "Link", line: 7 },
    ]);
  });

  test.each([
    { label: "blockquote line", md: "> quote\n---" },
    { label: "list item line", md: "- list\n---" },
    { label: "thematic break line", md: "***  \n---" },
    { label: "mid-line underline", md: "Not Setext\nfoo ---" },
    { label: "trailing text on underline", md: "Not Setext\n--- extra" },
  ])("ignores non-Setext underline after $label", ({ md }) => {
    expect(parseMarkdown(md, 1).headings).toEqual([]);
  });

  test.each([
    { label: "non-blockquote mid-line angle", md: "foo > not-quote\n---", expectedSlugs: ["foo--not-quote"] },
    {
      label: "non-break text with dashes",
      md: "foo ---\n---\n---x\n---\na---b\n---",
      expectedSlugs: ["foo----", "---x", "a---b"],
    },
  ])("extracts Setext heading for $label", ({ md, expectedSlugs }) => {
    expect(parseMarkdown(md, 1).headings.map((h: { slug: string }) => h.slug)).toEqual(expectedSlugs);
  });

  test("disambiguates colliding pre-suffixed heading slugs monotonically", () => {
    const seen = new Set<string>();
    expect(allocateHeadingSlug("Topic", seen)).toBe("topic");
    expect(allocateHeadingSlug("Topic 1", seen)).toBe("topic-1");
    expect(allocateHeadingSlug("Topic", seen)).toBe("topic-2");
  });

  test("strips inline formatting and wikilink syntax when slugifying a heading", () => {
    expect(
      slugifyHeadingBase(
        "  ![Alt Text](img.png) [[sub/page#s|Shown]] [[sub/page#sec]] [[plain]] ``code`` `x` \\# \\a *bold* ~del~  ",
      ),
    ).toBe("alt-text-shown-subpage-plain-code-x--a-bold-del");
  });
});

describe("Internal Markdown and wikilink target resolution", () => {
  test.each([
    {
      label: "exact root wikilink without ext",
      source: "wiki/a/b.md",
      link: { kind: "wikilink" as const, rawTarget: "nested/target", label: "nested/target", line: 1 },
      expected: { kind: "internal", targetFile: "wiki/nested/target.md" },
    },
    {
      label: "exact root wikilink with .md",
      source: "wiki/index.md",
      link: { kind: "wikilink" as const, rawTarget: "nested/target.md", label: "nested/target.md", line: 1 },
      expected: { kind: "internal", targetFile: "wiki/nested/target.md" },
    },
    {
      label: "wikilink spaces before pipe",
      source: "wiki/index.md",
      link: { kind: "wikilink" as const, rawTarget: "guide | Intro", label: "guide | Intro", line: 1 },
      expected: { kind: "internal", targetFile: "wiki/guide.md" },
    },
    {
      label: "wikilink with alias and fragment",
      source: "wiki/index.md",
      link: { kind: "wikilink" as const, rawTarget: "guide # intro | Intro ", label: "guide", line: 1 },
      expected: { kind: "internal", targetFile: "wiki/guide.md", fragment: "intro" },
    },
    {
      label: "local heading wikilink",
      source: "wiki/guide.md",
      link: { kind: "wikilink" as const, rawTarget: "#overview|Top", label: "#overview|Top", line: 1 },
      expected: { kind: "internal", targetFile: "wiki/guide.md", fragment: "overview" },
    },
    {
      label: "bundle-root slash link",
      source: "wiki/deep/a.md",
      link: { kind: "inline" as const, rawTarget: "/guide.md#sec", label: "g", line: 1 },
      expected: { kind: "internal", targetFile: "wiki/guide.md", fragment: "sec" },
    },
    {
      label: "relative dot and double slash link",
      source: "wiki/sub/a.md",
      link: { kind: "inline" as const, rawTarget: " ./b//c.md ", label: "c", line: 1 },
      expected: { kind: "internal", targetFile: "wiki/sub/b/c.md" },
    },
    {
      label: "file-relative link to raw source",
      source: "wiki/guide.md",
      link: { kind: "inline" as const, rawTarget: "../.superman/vault/raw/spec.pdf", label: "raw", line: 1 },
      expected: { kind: "internal", targetFile: ".superman/vault/raw/spec.pdf" },
    },
    {
      label: "candidate link to sibling candidate",
      source: ".superman/vault/candidates/a.md",
      link: { kind: "inline" as const, rawTarget: "b.md", label: "b", line: 1 },
      expected: { kind: "internal", targetFile: ".superman/vault/candidates/b.md" },
    },
    {
      label: "path containing non-leading colon",
      source: "wiki/guide.md",
      link: { kind: "inline" as const, rawTarget: "notes/http:copy.md", label: "n", line: 1 },
      expected: { kind: "internal", targetFile: "wiki/notes/http:copy.md" },
    },
    {
      label: "same-page percent-decoded fragment",
      source: "wiki/guide.md",
      link: { kind: "inline" as const, rawTarget: "#caf%C3%A9-r%C3%A9sum%C3%A9", label: "c", line: 1 },
      expected: { kind: "internal", targetFile: "wiki/guide.md", fragment: "café-résumé" },
    },
    {
      label: "external http url skipped",
      source: "wiki/guide.md",
      link: { kind: "inline" as const, rawTarget: "http://example.invalid/doc", label: "ext", line: 1 },
      expected: { kind: "external" },
    },
    {
      label: "external https url skipped",
      source: "wiki/guide.md",
      link: { kind: "inline" as const, rawTarget: "https://example.invalid/doc", label: "ext", line: 1 },
      expected: { kind: "external" },
    },
    {
      label: "external mailto skipped",
      source: "wiki/guide.md",
      link: { kind: "inline" as const, rawTarget: "mailto:docs@example.invalid", label: "mail", line: 1 },
      expected: { kind: "external" },
    },
  ])("resolves valid link $label", ({ source, link, expected }) => {
    expect(resolveWikiLinkTarget(source, link)).toStrictEqual(expected);
  });

  test.each([
    {
      label: "empty wikilink",
      source: "wiki/a.md",
      link: { kind: "wikilink" as const, rawTarget: "  ", label: "", line: 1 },
      code: "invalid-wikilink",
    },
    {
      label: "wikilink whitespace-only alias",
      source: "wiki/a.md",
      link: { kind: "wikilink" as const, rawTarget: "b|   ", label: "b|   ", line: 1 },
      code: "invalid-wikilink",
    },
    {
      label: "wikilink whitespace-only fragment",
      source: "wiki/a.md",
      link: { kind: "wikilink" as const, rawTarget: "b#   ", label: "b#   ", line: 1 },
      code: "invalid-wikilink",
    },
    {
      label: "wikilink leading slash",
      source: "wiki/a.md",
      link: { kind: "wikilink" as const, rawTarget: "/b", label: "/b", line: 1 },
      code: "path-escape",
    },
    {
      label: "wikilink NFD path",
      source: "wiki/a.md",
      link: { kind: "wikilink" as const, rawTarget: "cafe\u0301", label: "cafe", line: 1 },
      code: "path-escape",
    },
    {
      label: "wikilink traversal",
      source: "wiki/a.md",
      link: { kind: "wikilink" as const, rawTarget: "../secret", label: "../secret", line: 1 },
      code: "path-escape",
    },
    {
      label: "disallowed file scheme",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "file:///etc/passwd", label: "x", line: 1 },
      code: "path-escape",
    },
    {
      label: "empty inline destination",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "", label: "x", line: 1 },
      code: "broken-link",
    },
    {
      label: "empty trailing fragment",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "b.md#", label: "x", line: 1 },
      code: "broken-fragment",
    },
    {
      label: "malformed percent encoding",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "bad%ZZ.md", label: "x", line: 1 },
      code: "broken-link",
    },
    {
      label: "malformed fragment percent encoding",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "b.md#%ZZ", label: "x", line: 1 },
      code: "broken-fragment",
    },
    {
      label: "backslash in path",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "sub\\b.md", label: "x", line: 1 },
      code: "path-escape",
    },
    {
      label: "nul byte in path",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "sub%00b.md", label: "x", line: 1 },
      code: "path-escape",
    },
    {
      label: "escape to vault policy",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "../.superman/vault/vault.json", label: "x", line: 1 },
      code: "path-escape",
    },
    {
      label: "wiki page linking to candidate",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "../.superman/vault/candidates/draft.md", label: "x", line: 1 },
      code: "path-escape",
    },
    {
      label: "candidate link outside roots",
      source: ".superman/vault/candidates/draft.md",
      link: { kind: "inline" as const, rawTarget: "../../../README.md", label: "x", line: 1 },
      code: "path-escape",
    },
    {
      label: "escape above repo root and bounce back",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "../../wiki/b.md", label: "x", line: 1 },
      code: "path-escape",
    },
    {
      label: "bundle root escape into raw",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "/../.superman/vault/raw/source.md", label: "x", line: 1 },
      code: "path-escape",
    },
    {
      label: "bundle root escape above repo root",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "/../../etc/passwd", label: "x", line: 1 },
      code: "path-escape",
    },
    {
      label: "bundle root bounce above wiki root",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "/../wiki/target.md", label: "x", line: 1 },
      code: "path-escape",
    },
    {
      label: "bare bundle root slash",
      source: "wiki/a.md",
      link: { kind: "inline" as const, rawTarget: "/", label: "x", line: 1 },
      code: "path-escape",
    },
  ])("rejects invalid link $label", ({ source, link, code }) => {
    const res = resolveWikiLinkTarget(source, link);
    expect(res.kind).toBe("invalid");
    if (res.kind === "invalid") expect(res.code).toBe(code);
  });

  test("matches Unicode fragments case-insensitively after NFC normalization", () => {
    const slugs = new Set(["café-résumé"]);
    expect(matchesHeadingFragment("café-résumé", slugs)).toBe(true);
    expect(matchesHeadingFragment("Cafe\u0301-Re\u0301sume\u0301", slugs)).toBe(true);
    expect(matchesHeadingFragment("missing", slugs)).toBe(false);
  });
});

describe("ISO 8601 timestamp and calendar date validation", () => {
  test.each([
    { label: "UTC Z timestamp", input: "2026-12-16T12:00:00Z", epoch: Date.UTC(2026, 11, 16, 12, 0, 0) },
    { label: "first day of month", input: "2026-01-01T00:00:00Z", epoch: Date.UTC(2026, 0, 1, 0, 0, 0) },
    { label: "positive offset", input: "2026-12-16T14:30:00+02:30", epoch: Date.UTC(2026, 11, 16, 12, 0, 0) },
    { label: "negative offset", input: "2026-12-16T07:00:00-05:00", epoch: Date.UTC(2026, 11, 16, 12, 0, 0) },
    { label: "max offset +23:59", input: "2026-12-16T23:59:00+23:59", epoch: Date.UTC(2026, 11, 16, 0, 0, 0) },
    { label: "fractional seconds", input: "2026-12-16T12:00:00.25Z", epoch: Date.UTC(2026, 11, 16, 12, 0, 0, 250) },
    {
      label: "microsecond fraction",
      input: "2026-12-16T12:00:00.123456Z",
      epoch: Date.UTC(2026, 11, 16, 12, 0, 0, 123),
    },
    { label: "leap year 2024", input: "2024-02-29T23:59:59Z", epoch: Date.UTC(2024, 1, 29, 23, 59, 59) },
    { label: "century leap year 2000", input: "2000-02-29T00:00:00+00:00", epoch: Date.UTC(2000, 1, 29, 0, 0, 0) },
  ])("accepts valid explicit-offset timestamp $label", ({ input, epoch }) => {
    const res = parseIsoTimestamp(input);
    expect(res).toEqual({ ok: true, epochMs: epoch, value: input });
  });

  test.each([
    { label: "date-only string", input: "2026-12-16", needle: "date-only" },
    { label: "prefixed date string", input: "x2026-12-16", needle: "invalid ISO 8601" },
    { label: "prefixed timestamp", input: "x2026-12-16T12:00:00Z", needle: "invalid ISO 8601" },
    { label: "suffixed timestamp", input: "2026-12-16T12:00:00Zextra", needle: "invalid ISO 8601" },
    { label: "missing timezone offset", input: "2026-12-16T12:00:00", needle: "invalid ISO 8601" },
    { label: "space instead of T", input: "2026-12-16 12:00:00Z", needle: "invalid ISO 8601" },
    { label: "non-leap Feb 29 2026", input: "2026-02-29T00:00:00Z", needle: "invalid calendar day" },
    { label: "century non-leap Feb 29 2100", input: "2100-02-29T00:00:00Z", needle: "invalid calendar day" },
    { label: "April 31", input: "2026-04-31T00:00:00Z", needle: "invalid calendar day" },
    { label: "month 13", input: "2026-13-01T00:00:00Z", needle: "invalid calendar month" },
    { label: "month 00", input: "2026-00-01T00:00:00Z", needle: "invalid calendar month" },
    { label: "day 00", input: "2026-01-00T00:00:00Z", needle: "invalid calendar day" },
    { label: "hour 24", input: "2026-12-16T24:00:00Z", needle: "invalid time component" },
    { label: "minute 60", input: "2026-12-16T12:60:00Z", needle: "invalid time component" },
    { label: "second 60", input: "2026-12-16T12:00:60Z", needle: "invalid time component" },
    { label: "offset hour 24", input: "2026-12-16T12:00:00+24:00", needle: "invalid UTC offset" },
    { label: "offset minute 60", input: "2026-12-16T12:00:00-01:60", needle: "invalid UTC offset" },
  ])("rejects invalid timestamp $label", ({ input, needle }) => {
    const res = parseIsoTimestamp(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain(needle);
  });

  test.each([
    {
      label: "leap day",
      input: "2024-02-29",
      expected: { ok: true, year: 2024, month: 2, day: 29, value: "2024-02-29" },
    },
    {
      label: "year start",
      input: "2026-01-01",
      expected: { ok: true, year: 2026, month: 1, day: 1, value: "2026-01-01" },
    },
    {
      label: "year end",
      input: "2026-12-31",
      expected: { ok: true, year: 2026, month: 12, day: 31, value: "2026-12-31" },
    },
  ])("accepts valid calendar date $label", ({ input, expected }) => {
    expect(parseIsoDate(input)).toEqual(expected);
  });

  test.each([
    { label: "non-leap Feb 29", input: "2026-02-29", needle: "invalid calendar day" },
    { label: "month 00", input: "2026-00-15", needle: "invalid calendar month" },
    { label: "month 13", input: "2026-13-01", needle: "invalid calendar month" },
    { label: "day 00", input: "2026-06-00", needle: "invalid calendar day" },
    { label: "prefixed date", input: "x2026-06-15", needle: "expected YYYY-MM-DD" },
    { label: "full timestamp", input: "2026-12-16T10:00:00Z", needle: "expected YYYY-MM-DD" },
  ])("rejects invalid calendar date $label", ({ input, needle }) => {
    const res = parseIsoDate(input);
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.reason).toContain(needle);
  });
});
