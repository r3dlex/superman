# 02: G13 counts TypeScript and JavaScript prose comments

**What to build:** G13 reads every tracked file of the TypeScript and JavaScript family with superman's own scanner and counts each comment that is no tool directive as a prose comment: line, block and documentation comments, in tests as in source. A tool directive is a comment that matches an entry of the baseline file's directive list in text and in position; the same text anywhere else is a prose comment, and an inline suppression is never a tool directive. Source that the scanner cannot reconcile fails G13 (spec *superman's own scanner for TypeScript and JavaScript*; stories 2, 3, 8, 9, 10 and 14). What correct lexing must handle is listed in `research.md`, section 3.5. Whether the scanner extends the import-graph provider's lexer is decided here.

**Blocked by:** 01

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] A line comment, a block comment and a documentation comment each fail G13 on a fixture repository, and so does a comment inside a template substitution. Each finding names the file and the comment's line.
- [ ] `//` and `/*` inside a string, a template literal, a regular-expression literal and JSX text are no comments. A hashbang line is no comment.
- [ ] The triple-slash reference directive at the top of a file passes when the directive list names it there. The same line in the middle of a file is a prose comment, and so is the line at the top when the list does not name it.
- [ ] A directive whose entry allows free text after it passes with that text.
- [ ] Inline suppressions (`biome-ignore`, `archgate-ignore`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`, `eslint-disable`, `deno-lint-ignore`) are refused if listed in the directive list and are always counted as prose comments (story 10).
- [ ] An unterminated comment, template or regular-expression literal fails G13 and names the file. Such a file never counts as zero.
- [ ] Every file extension of the family is read, declaration files and JSX files included.
- [ ] The TypeScript and JavaScript scanner fixtures of the spec's *Testing Decisions* pass against the scanner, each paired valid and invalid.

Start with a line comment in a TypeScript fixture through `superman gate pre-pr`.
