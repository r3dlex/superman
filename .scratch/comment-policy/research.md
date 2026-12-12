# Comment-ban enforcement per language: findings

Researched 2026-12-12. Every source below was fetched that day. Three labels are used:

- **Verified**: read in the cited primary source.
- **Tested**: run in a scratch directory outside the repository (commands and inputs in section 9).
- **UNVERIFIED**: not confirmed from a primary source in this pass; kept so the gap is visible.

Source keys in square brackets resolve in section 10.

## 1. Result in one table

| Language | Built-in rule that bans all comments | Custom rule can see comments | Doc construct: code or comment; executed? |
|---|---|---|---|
| TS/JS | No. Biome: none [B-rules]; a `noComments` request was converted to a discussion on 2026-11-14 [B-13179]. ESLint core: none; third-party `eslint-plugin-no-comments` exists [ESL-plugin]. deno lint: none [D-lint]. | Biome GritQL: no [B-grit]. Biome JS plugin: yes from 2.6.9, not in pinned 2.6.4 [B-changelog] (tested). Deno lint plugin: yes [D-dts] (tested). ESLint: yes [ESL-custom]. | JSDoc/TSDoc are comments. `deno test --doc` runs fenced code in JSDoc [D-doc]. In checked `.js` files JSDoc carries types [TS-jsdoc]. |
| Elixir | No. Credo: none [CR-config]. | Yes. Credo checks get `SourceFile.ast_with_comments/1` [CR-tag]; Elixir has `Code.string_to_quoted_with_comments/2` [EX-code]. | `@moduledoc`/`@doc`/`@typedoc` are module attributes, so code [EX-docs]. Doctests run from them [EX-doctest]. |
| Rust | No. Clippy: none among 842 declared lints [CL-lints]; rustc: none. | Yes, by re-lexing source text; Clippy does this itself [CL-unsafe]. Needs dylint and rustc internals [DYL]. | `///` and `//!` are sugar for `#[doc]` attributes [RS-comments]. rustdoc runs their code blocks [RD-doctest]. |
| C# | No. StyleCop.Analyzers, Roslynator, .NET IDE rules: none [SC-read] [ROSL] [NET-style]. | Yes. Comments are syntax trivia in Roslyn [RO-syntax] [RO-kind]. | `///` and `/** */` are ordinary comments per the standard [CS-doc]. Not executed. Feed the XML doc file and CS1591 [NET-cs1591]. |
| Python | No. Ruff: none [RUFF-rules]; pylint: none [PL-msgs]; flake8/pycodestyle: none found. | Ruff: no plugin system [RUFF-faq]. flake8 plugins get `file_tokens` [F8-params]; pylint has token checkers [PL-custom]; stdlib `tokenize` returns comments [PY-tok]. | Docstrings are string literals stored in `__doc__`, so code [PY-compound]. `doctest` runs them [PY-doctest]. |
| Haskell | No. HLint: none [HL-hints]. | HLint user hints: no (expression rewrites and restrictions only) [HL-readme]. Through the GHC parser: yes, HLint's own comment hint reads `EpaComment` [HL-comment] [GHC-ann]. | Haddock `-- \|`, `-- ^` are comments unless GHC runs with `-haddock` [GHC-using] [HADDOCK]. `doctest` runs `>>>` lines inside them [DOCTEST]. |

No language has a ready-made rule. Every ecosystem except Ruff and HLint's user configuration allows a custom one, each in a different plugin system.

## 2. Where the brief's hypotheses did not hold

1. **"Clippy/rustc lints and dylint run after comments are stripped."** Half right. Non-doc comments are "interpreted as a form of whitespace" [RS-comments] and are absent from the AST, but a lint pass can fetch the source text behind a span and re-lex it. Clippy's `undocumented_unsafe_blocks` imports `rustc_lexer::{FrontmatterAllowed, TokenKind, tokenize}` for exactly that [CL-unsafe]. A dylint lint is a rustc `LateLintPass` [DYL], so it can do the same.
2. **"A Biome GritQL plugin cannot match comments."** Confirmed [B-grit] (tested). Missing from the brief: Biome also has JavaScript plugins, and those gained trivia APIs in 2.6.9 [B-changelog]. The pinned 2.6.4 does not have them.
3. **"`// SAFETY:` is required by Clippy."** True only when `undocumented_unsafe_blocks` is enabled; it is in the `restriction` group [CL-unsafe]. A second lint requires comments: `undocumented_may_panic_call` (pedantic) wants `// Panic:` above configured calls [CL-panic].
4. **"`// #region`."** VS Code documents the TS/JS markers as `//#region` and `//#endregion` [VSCODE]. Editor-only; no build tool reads them.
5. **"C# doc comments."** The standard says they "are simply ordinary comments" [CS-doc]. Roslyn parses them as structured trivia only when `DocumentationMode` is `Parse` or `Diagnose`; under `None` it "treats documentation comments as regular comments" [RO-docmode].
6. **Not in the brief: Archgate itself.** Archgate 0.61.0 reads `// archgate-ignore` comments and offers `ctx.ast(path, lang, { comments: true })` for "comment-governance rules" [AG-docs] [AG-changelog]. Its TS/JS extractor is a hand-written scanner that mis-lexes regex literals and JSX text [AG-src] (tested). See 3.2.
7. **Not in the brief: tools that require comments.** See section 7.2.

## 3. TypeScript / JavaScript

### 3.1 Built-in rules

- **Biome.** The rule index lists four rules whose description concerns comments: `noCommentText` (comment-shaped JSX text), `noTsIgnore`, `noTripleSlashReference`, `useSingleJsDocAsterisk` [B-rules]. None reports comments in general. Issue #13179 (2026-11-14) proposed `noComments` with `allowKinds`/`allowPatterns` options; a maintainer locked it and converted it to a discussion the same day [B-13179]. The outcome of that discussion is UNVERIFIED. Note the index documents the latest release (2.6.11 at fetch), not 2.6.4.
- **ESLint core** (contrast only). Comment rules are `no-inline-comments`, `no-warning-comments`, `capitalized-comments`; the stylistic ones are deprecated [ESL-rules]. None bans all comments. The third-party `eslint-plugin-no-comments` (rule `no-comments/disallowComments`, `allow` prefix list, 60,042 downloads in the week ending 2026-12-11) does [ESL-plugin]. Its stated motive is keeping notes and sensitive information out of shipped files, not readability.
- **deno lint.** Comment-related built-ins are `ban-ts-comment`, `ban-untagged-todo`, `ban-untagged-ignore`, `ban-unused-ignore`, `ban-unknown-rule-code`, `jsx-no-comment-text-nodes` [D-lint]. None bans all comments.

### 3.2 Can a custom rule see comments

| Mechanism | Sees comments | Status | Evidence |
|---|---|---|---|
| Biome GritQL plugin | No | stable | `range()` "does not ... make comments independently matchable" [B-grit]; issue #10474 documents four failed pattern forms [B-10474]. Tested on 2.6.11: a `` `// $c` `` pattern matched nothing. |
| Biome JS plugin, 2.6.9 and later | Yes | Developer Preview: "Breaking changes can happen in patch releases" [B-plugins] | `leadingTrivia()`, `trailingTrivia()`, `leadingComments()`, `trailingComments()`, `TriviaPiece.isComment()` added by PR #13195, released in 2.6.9 [B-changelog] [B-jsplug]. Tested on 2.6.11: a 15-line rule reported all 10 comments in the sample and nothing else. |
| Biome JS plugin, pinned 2.6.4 | No | same | Tested: 2.6.4 loads the plugin, `leadingComments` is not a function, Biome prints the `TypeError` as an *info* diagnostic and exits 0. The rule fails open. |
| Deno lint plugin | Yes | "still evolving and may change" [D-plug]; namespace tagged `@experimental` [D-dts] | `context.sourceCode.getAllComments()` [D-dts]. Tested on Deno 2.9.9: reported the same 10 comments, no false positives. |
| Archgate 0.61.0 `ctx.ast(..., { comments: true })` | Unreliably | stable API, present since 0.49.0 [AG-changelog] | `extractJsComments` skips string and template literals but "regex literals are NOT tracked -- a known blind spot" [AG-src]. Tested on the sample: 3 false comments, 4 real comments missed, including a `biome-ignore` directive and the only comment in the `.tsx` file. |
| TypeScript compiler API | Yes | stable | `getLeadingCommentRanges`, `getTrailingCommentRanges`, `forEachLeadingCommentRange`, `getShebang` are exported from the scanner [TS-scanner]. Not tested. |
| ESLint custom rule | Yes | stable | `sourceCode.getAllComments()` [ESL-custom] |

Biome's comment classification is by line breaks, not syntax: a `/* */` on one line is `singleLineComment` [B-jsplug]. A rule that separates JSDoc from other comments must read the text.

### 3.3 Documentation constructs

- JSDoc and TSDoc are block comments. Nothing in ECMAScript distinguishes them [ES-lex].
- They are not inert:
  - In a `.js` file under `// @ts-check` or `checkJs`, JSDoc tags such as `@type`, `@param`, `@returns`, `@typedef`, `@template`, `@satisfies` are the type annotations [TS-jsdoc].
  - `stripInternal` removes declarations whose JSDoc has `@internal` from emitted `.d.ts` files [TS-strip].
  - `/** @jsx h */` and `/** @jsxImportSource preact */` select the JSX factory per file [TS-jsx] [TS-jsxis].
  - `deno test --doc` extracts fenced code blocks from JSDoc and runs them as tests [D-doc]. Deleting such a JSDoc block deletes a test.

### 3.4 Directives to allowlist

| Directive | Reader | Notes | Source |
|---|---|---|---|
| `#!...` first line | OS, runtimes | A `HashbangComment`, not a `Comment`; only valid at the start of a Script or Module | [ES-lex] 12.5 |
| `/// <reference path/types/lib/no-default-lib ... />`, `/// <amd-module />`, `/// <amd-dependency />` | tsc, Deno | Only a directive at the top of the file; elsewhere "treated as regular single-line comments" | [TS-triple] |
| `// @ts-check`, `// @ts-nocheck` | tsc | File level, in `.js` files | [TS-jsintro] |
| `// @ts-expect-error`, `// @ts-ignore` | tsc | Line before the error. The scanner's pattern anchors only the start of the comment, so free text may follow; a block-comment form is also recognised | [TS-39] [TS-jsintro] [TS-scanner] |
| `/** @jsx ... */`, `/** @jsxImportSource ... */` | tsc, Babel | JSDoc-shaped | [TS-jsx] [TS-jsxis] |
| `/** @internal */` | tsc `stripInternal` | Changes `.d.ts` output | [TS-strip] |
| `// biome-ignore <category>: <reason>`, `// biome-ignore-all ...`, `// biome-ignore-start ...`, `// biome-ignore-end ...` | Biome | Reason is mandatory free prose; `-all` only at top of file | [B-supp] |
| `// deno-lint-ignore <codes>`, `// deno-lint-ignore-file [codes]` | deno lint | Optional `-- reason` tail; `-file` must precede the first statement | [D-lintcli] |
| `// deno-fmt-ignore`, `// deno-fmt-ignore-file` | deno fmt | | [D-fmt] |
| `// deno-coverage-ignore`, `-start`, `-stop`, `-file` | deno coverage | Trailing text allowed; must be a `//` comment, the `/* */` form is not valid | [D-cov] |
| `// @ts-types="..."`, `// @ts-self-types="..."` | Deno | Type resolution for a JS import | [D-ts] |
| `/* v8 ignore next [n] */`, `if`, `else`, `start`, `stop`, `file` | Vitest v8 provider | Under TypeScript the hint needs `-- @preserve`, because esbuild strips other comments | [V-cov] [ASTV8] |
| `/* istanbul ignore ... */`, `/* c8 ignore next [n] */`, `/* c8 ignore start */`, `/* c8 ignore stop */` | istanbul, c8, Vitest | | [C8] [ASTV8] |
| `/* node:coverage disable */`, `enable`, `ignore next [n]` | `node --test` coverage | | [NODE-test] |
| `// Stryker disable [next-line] <mutators>[: reason]`, `// Stryker restore ...` | StrykerJS | Free-prose reason after the colon | [STRYKER] |
| `// archgate-ignore <ADR>/<rule> <reason>`, `// archgate-ignore-file ...` | Archgate | Reason required; also `#` and `<!-- -->` forms | [AG-docs] |
| `/* @__PURE__ */`, `/* #__PURE__ */`, `/* @__NO_SIDE_EFFECTS__ */` | Rollup; other bundlers UNVERIFIED | Must immediately precede the call | [ROLLUP] |
| `// @vitest-environment <name>` | Vitest | | [V-env] |
| `//# sourceMappingURL=...`, `//# sourceURL=...` | engines, debuggers | Legacy `//@` prefix also accepted | [ECMA426] |
| `/*! ... */`, comments containing `@license` or `@preserve` | esbuild and other minifiers | "Legal comments" survive minification | [ESBUILD] |
| `//#region`, `//#endregion` | VS Code folding | Editor only | [VSCODE] |

UNVERIFIED and probably irrelevant to this repository: `// @deno-types`, webpack magic comments, `/* @vite-ignore */`, `// prettier-ignore`, ESLint directive comments.

Two design consequences follow from the table:

- **Several directives carry mandatory or permitted free prose** (`biome-ignore`, `archgate-ignore`, `Stryker disable`, `deno-lint-ignore`, `@ts-expect-error`). A closed allowlist therefore has to be a list of prefixes with a grammar, not a list of exact strings, and prose survives inside the tail.
- **Position decides whether some of them are directives at all** (triple-slash, `@ts-check`, `deno-lint-ignore-file`, `biome-ignore-all`). An allowlist that matches text alone lets a misplaced directive through as an ordinary comment.

### 3.5 What correct lexing requires

- The lexical grammar has five goal symbols. Whether `/` starts a regex or a division depends on the syntactic context, so a lexer without parser feedback cannot decide it [ES-lex] clause 12.
- Regex literals may contain `//`, `/*`, quotes and backticks [ES-lex] 12.9.5.
- Template literals nest: a substitution `${ }` holds arbitrary code, including comments and further templates [ES-lex] 12.9.6.
- `MultiLineComment` does not nest [ES-lex] 12.4.
- Hashbang is a separate production valid only at offset 0 [ES-lex] 12.5.
- In Scripts (not Modules) `<!--` and `-->` also start single-line comments [ES-B] B.1.1.
- JSX text is not JavaScript: `//`, `/*`, `'` and `"` inside `JSXText` are plain characters; a comment needs `{/* */}` [JSX].

The Archgate test in 3.2 shows each of the first, third and last points failing in a real hand-written scanner.

## 4. Elixir

1. **Built-in rule.** None. Credo's default configuration lists 116 checks. The comment-related ones are `Design.TagTODO`, `Design.TagFIXME`, `Design.RedundantConfigComments` (stale `credo:disable` comments), `Readability.ModuleDoc`, and in the disabled list `Design.SkipTestWithoutComment`, which *requires* a comment above a skip tag [CR-config] [CR-skip].
2. **Custom rule.** Yes. Credo checks call `SourceFile.ast_with_comments/1`, which wraps `Code.string_to_quoted_with_comments/2` (Elixir 1.13 and later) and returns `%{line:, column:, text:, ...}` maps [CR-tag] [CR-code] [EX-code]. This uses the compiler's tokenizer, so it is exact.
3. **Docs.** `@moduledoc`, `@doc`, `@typedoc` are module attributes holding strings. The guide has a section titled "Documentation != Code comments" and states that code comments can all be removed without changing behaviour, whereas documentation is a contract [EX-docs]. `ExUnit.DocTest` generates tests from `iex>` examples in `@moduledoc` and `@doc` [EX-doctest]. A comment scanner does not see them; a policy that covers them needs an AST rule, and removing them removes doctests.
4. **Directives.**

| Directive | Reader | Source |
|---|---|---|
| `# credo:disable-for-this-file [check or /regex/]`, `# credo:disable-for-next-line`, `# credo:disable-for-previous-line`, `# credo:disable-for-lines:<n>` | Credo | [CR-comments] |
| `# sobelow_skip ["Module"]` | Sobelow; function level only | [SOBELOW] |
| `# coveralls-ignore-start`, `# coveralls-ignore-stop`, `# coveralls-ignore-next-line` | ExCoveralls | [EXCOV] |
| `# styler:sort` | Styler | [STYLER] |

   No comment directive found for `mix format` [EX-format] or muex (README only) [MUEX]. UNVERIFIED: that a `#!` line in an `.exs` script is an ordinary `#` comment (it follows from the tokenizer rule, but no doc states it).
5. **Lexing.** The syntax reference has no section on comments; the rule lives in the tokenizer: `#` to end of line, with bidirectional-formatting and line-break characters rejected inside comments [EX-tok]. A naive `#` regex is wrong for:
   - `?#`, a character literal [EX-tok] [EX-bin];
   - `#{expr}` interpolation, stated for lowercase sigils in [EX-syntax]; for strings, charlists and quoted atoms UNVERIFIED in this pass;
   - heredocs `"""` and `'''` [EX-syntax];
   - sigils with eight delimiter pairs plus heredoc forms, where uppercase sigils do no interpolation, for example `~r/#/` and `~S(#{x})` [EX-syntax] [EX-sigils].

## 5. Rust

1. **Built-in rule.** None. Of Clippy's 842 declared lints, those touching comments shape doc comments (`doc_markdown`, `empty_docs`, `suspicious_doc_comments`, `four_forward_slashes`, `tabs_in_doc_comments`, ...) or *require* text (`undocumented_unsafe_blocks`, `missing_safety_doc`, `missing_docs_in_private_items`, `undocumented_may_panic_call`) [CL-lints]. rustc has `missing_docs` (allow by default) and `unused_doc_comments` [RC-lints].
2. **Custom rule.** Possible, with caveats. See section 2 item 1. dylint lints are compiled against rustc internals and run through rustc drivers that dylint stores per toolchain [DYL]; `clippy_utils` "provides no stability guarantees" [DYL].
3. **Docs.** `///` and `/** */` are "a special syntax for `doc` attributes": `/// Foo` becomes `#[doc=" Foo"]`; `//!` and `/*! */` become `#![doc=...]` [RS-comments]. So the lexer classifies them as comments and the parser turns them into code. Exactly three slashes: `////` and `/***/` are plain comments [RS-comments]. rustdoc compiles and runs the fenced code blocks in them as tests [RD-doctest].
4. **Directives.** Rust tooling mostly uses attributes, as the brief guessed.

| Directive | Reader | Shape | Source |
|---|---|---|---|
| `// SAFETY: ...` | Clippy `undocumented_unsafe_blocks` (restriction) | comment, free prose | [CL-unsafe] |
| `// Panic: ...` | Clippy `undocumented_may_panic_call` (pedantic, configured via `may-panic-functions`) | comment, free prose | [CL-panic] [CL-conf] |
| `/// cbindgen:ignore`, `/// cbindgen:field-names=[..]` and others | cbindgen | doc comment | [CBINDGEN] |
| regex markers chosen by the project via `--excl-line`, `--excl-start`, `--excl-stop` | grcov | comment | [GRCOV] |
| `#!...` first line | OS | not a comment; removed before tokenization unless followed by `[` | [RS-shebang] |
| `#[rustfmt::skip]` | rustfmt | attribute | [RUSTFMT] |
| `#[mutants::skip]`, `#[cfg_attr(test, mutants::skip)]` | cargo-mutants | attribute | [MUTANTS] |
| `#[coverage(off)]`, `#[cfg(not(tarpaulin_include))]`, `#[tarpaulin::skip]` | cargo-llvm-cov, tarpaulin | attribute | [LLVMCOV] [TARPAULIN] |

   UNVERIFIED: rust-analyzer `// region:` folding markers; compiletest and ui_test `//@` and `//~` annotations in test fixtures.
5. **Lexing.** [RS-comments] [RS-tokens] [RS-shebang]
   - Block comments nest, including across doc and non-doc kinds.
   - Raw strings `r#"..."#` with up to 255 hashes, plus byte, raw byte, C and raw C string forms; none process `//`.
   - `'a` is a lifetime and `'a'` a character literal; the grammar separates them by a negative lookahead for the closing quote.
   - Doc versus plain is decided by exact prefix (`///` yes, `////` no; `/**` yes, `/***` and `/**/` no).
   - A carriage return is forbidden inside doc comments.
   - A shebang is not a shebang if `[` follows after whitespace or non-doc comments.

## 6. C#, Python, Haskell

### 6.1 C#

1. **Built-in rule.** None. StyleCop.Analyzers regulates comment form (SA1005, SA1108, SA1120, SA1512, SA1515, SA1626) [SC-read] and requires documentation and headers (SA1600, SA1633) [SC-doc]. Roslynator has 340 analyzers; 16 mention comments, none bans them [ROSL]. The .NET IDE rule index has only IDE0073, which *requires* a header [NET-style] [NET-ide0073]. Sonar S125 targets commented-out code only [SONAR].
2. **Custom rule.** Yes. Roslyn trees are full fidelity and hold comments as trivia on tokens [RO-syntax]. Kinds: `SingleLineCommentTrivia`, `MultiLineCommentTrivia`, `SingleLineDocumentationCommentTrivia`, `MultiLineDocumentationCommentTrivia` [RO-kind]. Which kind a `///` gets depends on `DocumentationMode` [RO-docmode].
3. **Docs.** Comments, by the standard: "such comments are simply ordinary comments" (Annex D, informative) [CS-doc]. The compiler copies them into the XML documentation file and checks tags against signatures [NET-xmldoc]. With the documentation file enabled, CS1591 warns on every undocumented public member [NET-cs1591] [NET-props]. No doctest mechanism.
4. **Directives.**

| Directive | Reader | Source |
|---|---|---|
| `// <auto-generated>` or `// <auto-generated/>` in the first comment block (also `<autogenerated`) | Roslyn analyzers skip the file; the nullable context is *disabled* for it | [RO-gen] [NET-lang] [NET-config] |
| `// Stryker disable [once] <mutators>[: reason]`, `// Stryker restore ...` | Stryker.NET; block comments accepted but discouraged | [STRYKERNET] |
| `// ReSharper disable once <Id>`, `// ReSharper disable <Id>` (to end of file); `// ReSharper restore <Id>` UNVERIFIED | ReSharper, Rider | [RESHARPER] |
| `// csharpier-ignore`, `// csharpier-ignore-start`, `// csharpier-ignore-end` | CSharpier | [CSHARPIER] |
| file header comment | IDE0073 `file_header_template`, SA1633 | [NET-ide0073] [SC-doc] |

   Not comments: `#pragma`, `#region`, `#nullable`, `#if`, `#line` are pre-processing directives [CS-lex] 6.5; `#!` and `#:` lines in file-based apps are directives [NET-fba]. UNVERIFIED: `// lang=regex` language-injection comments, `// NOSONAR`, dotCover comments.

   The `<auto-generated>` header is the one C# comment with compile-time effect: removing it turns nullable analysis back on for that file.
5. **Lexing.** [CS-lex] [CS-raw]
   - Comments do not nest and are not processed inside character and string literals (6.3.3).
   - Verbatim strings `@"..."` span lines and escape quotes by doubling (6.4.5.6).
   - Raw string literals open with three or more quotes and close with the same count [CS-raw].
   - Interpolated strings hold an `expression` in each hole (12.8.3) [CS-expr].
   - Skipped `#if` sections are "not subject to lexical analysis", so `//` inside them is not a comment (6.5.5).
   - Only `#define`, `#undef`, `#if`, `#elif`, `#else`, `#endif`, `#line`, `#endregion` and `#nullable` lines may end in a single-line comment; on `#region`, `#error`, `#warning` and `#pragma` lines the trailing text belongs to the directive (6.5.1).

### 6.2 Python

1. **Built-in rule.** None. Ruff's comment rules: ERA001 commented-out code, FIX001-004 and TD001-007 for TODO tags, E261-E266 spacing, PLR2044 empty comment, PYI033 type comments, RUF100-RUF106 suppression hygiene [RUFF-rules]. Pylint: `fixme`, `empty-comment`, `wrong-spelling-in-comment` [PL-msgs]. Five plausible flake8 plugin names were probed on PyPI; only `flake8-comments` ("find redundant comments") exists. Absence of a ban plugin under other names is UNVERIFIED.
2. **Custom rule.** Ruff "does not yet support third-party plugins" [RUFF-faq]. flake8 plugins can request `file_tokens` [F8-params]. Pylint supports token checkers [PL-custom]. The standard library `tokenize` module "returns comments as tokens" [PY-tok].
3. **Docs.** A docstring is "a string literal that occurs as the first statement" of a module, function or class [PEP257]; it becomes `__doc__` [PY-compound]; `-OO` discards docstrings [PY-cmd]. `doctest` executes the interactive examples in them [PY-doctest]. Sphinx autodoc additionally reads `#:` comments as attribute documentation [SPHINX].
4. **Directives.**

| Directive | Reader | Source |
|---|---|---|
| `#!...` first line | OS | Ruff EXE001-005 [RUFF-rules] |
| `# -*- coding: <enc> -*-`, any comment on line 1 or 2 matching `coding[=:]\s*([-\w.]+)` | the interpreter | [PY-lex] [PEP263] |
| `# /// script` ... `# ///` blocks | uv, pipx and other PEP 723 runners | [PEP723] |
| `# type: ignore[code]`; alone at top of file it silences the file; `# type: <T>` type comments | type checkers | [PEP484] |
| `# mypy: <flags>` | mypy | [MYPY] |
| `# pyright: strict`, `basic`, `<rule>=<level>`, `# pyright: ignore[rules]` | Pyright | [PYRIGHT] |
| `# noqa[: codes]`, `# flake8: noqa` | flake8, Ruff | [F8-noqa] [RUFF-linter] |
| `# ruff: noqa[: codes]`, `# ruff: ignore[codes]`, `# ruff: disable[codes]`, `# ruff: enable[codes]`, `# ruff: file-ignore[codes]`, `# ruff: isort: ...` | Ruff | [RUFF-linter] |
| `# isort: skip_file`, `skip`, `off`, `on`, `split`, `dont-add-imports` | isort, Ruff | [ISORT] |
| `# fmt: off`, `# fmt: on`, `# fmt: skip`, `# yapf: disable`, `# yapf: enable` | Black, Ruff formatter | [BLACK] [RUFF-fmt] |
| `# pylint: disable=`, `enable=`, `disable-next=` | Pylint | [PL-ctl] |
| `# pragma: no cover`, `# pragma: no branch` | coverage.py; patterns are configurable regexes | [COVERAGE] |
| `# pragma: no mutate`, `no mutate block`, `no mutate start`, `no mutate end` | mutmut | [MUTMUT] |
| `# nosec [ids]` | Bandit | [BANDIT] |
| `# doctest: +FLAG` | doctest; lives inside docstring examples, so it is string content | [PY-doctest] |
| `#:` | Sphinx autodoc | [SPHINX] |

   UNVERIFIED: `# ty: ignore`, `# pyre-ignore`, `# pytype: disable`, `# nosemgrep`, `# noinspection`, `# %%` cell markers.
5. **Lexing.** "A comment starts with a hash character that is not part of a string literal, and ends at the end of the physical line" [PY-lex]. A regex is wrong for triple-quoted strings, raw and bytes prefixes, and f-strings. Since Python 3.12 a replacement field may contain a real comment, after which everything to the end of the line is comment, including a closing brace or quote [PY-lex] [PEP701]. `tokenize` handles all of this.

### 6.3 Haskell

1. **Built-in rule.** None. HLint's only comment hints are "Use pragma syntax" and "Fix pragma markup" [HL-hints] [HL-comment].
2. **Custom rule.** HLint's user configuration adds expression rewrites (`lhs`/`rhs`) and restrictions on extensions, flags, modules and functions; nothing addresses comments [HL-readme]. A tool built on the GHC parser can read them: HLint's own hint iterates `ghcComments` of type `LEpaComment`, and GHC distinguishes `EpaLineComment`, `EpaBlockComment` and `EpaDocComment` [HL-comment] [GHC-ann].
3. **Docs.** "A Haddock documentation annotation is a comment that begins with `-- |` or `-- ^`. Seen as ordinary comments, these are ignored by the Haskell compiler" [HADDOCK]. With `-haddock` GHC parses them [GHC-using]. `doctest` runs `>>>` examples and uses the `-- $setup` named chunk for setup code [DOCTEST]. Haddock also reads `-- *` section headers in export lists and `-- $name` chunks [HADDOCK].
4. **Directives.**

| Directive | Reader | Source |
|---|---|---|
| `{-# LANGUAGE .. #-}`, `OPTIONS_GHC`, `INLINE`, `NOINLINE`, `INLINABLE`, `SPECIALIZE`, `UNPACK`, `MINIMAL`, `COMPLETE`, `DEPRECATED`, `WARNING`, `RULES`, `SOURCE`, `LINE`, `OVERLAPPING` and the rest | GHC. "Lexically, pragmas appear as comments" | [H2010-12] [GHC-pragmas] |
| `{-# OPTIONS_HADDOCK hide, prune #-}` | Haddock | [HADDOCK] |
| `{-# ANN module "HLint: ignore" #-}`, `{-# HLINT ignore "Hint" #-}`, `{- HLINT ignore "Hint" -}` | HLint; three equivalent spellings, the last a plain comment | [HL-readme] |
| `{- ORMOLU_DISABLE -}`, `{- ORMOLU_ENABLE -}`, `{- FOURMOLU_DISABLE -}`, `{- FOURMOLU_ENABLE -}` | Ormolu, Fourmolu | [ORMOLU] [FOURMOLU] |
| `-- stack script --snapshot ...` on line 1, or line 2 after a shebang | Stack script interpreter | [STACK] |
| `{- cabal: ... -}`, `{- project: ... -}` | `cabal run` scripts | [CABAL] |
| `{-@ ... @-}` | LiquidHaskell specifications; verified by its plugin | [LH] |
| `-- $setup`, `-- >>>`, `-- prop>` | doctest | [DOCTEST] |

   UNVERIFIED: in-source suppressions for Stan (README shows only a CLI/config `ignore`), hpc, weeder.
5. **Lexing.** [H2010-2]
   - A line comment is two or more dashes that do "not form part of a legal lexeme": `-->` and `|--` are operators, `--foo` is a comment.
   - `{- -}` nests to any depth; `{---` starts a nested comment.
   - A commented-out string containing `{-` or `-}` "will interfere with the nested comments".
   - Pragmas share the comment lexeme.
   - GHC quasi-quotes `[q| ... |]` hold "an arbitrary string" [GHC-th].
   - In literate `.lhs` files comment is the default and code is marked [H2010-10].

## 7. Cross-language findings

### 7.1 Where an exact comment stream comes from without writing a lexer

| Language | Source of exact comments | Cost |
|---|---|---|
| TS/JS | Deno lint plugin (tested), Biome 2.6.9+ JS plugin (tested), TypeScript scanner API [TS-scanner] | first two are preview APIs |
| Elixir | `Code.string_to_quoted_with_comments/2` [EX-code] | needs Elixir 1.13+ on the runner |
| Rust | `rustc_lexer::tokenize` [CL-unsafe] | compiler-internal crate; standalone availability UNVERIFIED |
| C# | Roslyn `SyntaxTree` trivia [RO-syntax] | needs the .NET SDK |
| Python | stdlib `tokenize` [PY-tok] | needs Python |
| Haskell | GHC parser comments [GHC-ann] | needs GHC or ghc-lib-parser |
| all six | tree-sitter grammars model comments as nodes: `comment` (TypeScript, Python, C#, Elixir), `line_comment`/`block_comment`/`doc_comment` (Rust), `comment`/`haddock`/`pragma` (Haskell) [TS-nodes]. ast-grep ships all six languages and matches by node `kind` [ASTGREP]. | a parser dependency; not tested |

A superman-owned scanner that hand-writes six lexers must reproduce every item in the lexing lists above. Archgate's attempt at one language shows the failure mode (3.2).

### 7.2 Rules that require what the policy forbids

A gated repository that enables any of these cannot also pass a total ban:

- Rust: `undocumented_unsafe_blocks`, `undocumented_may_panic_call`, `missing_docs`, `missing_docs_in_private_items` [CL-unsafe] [CL-panic] [RC-lints].
- C#: CS1591 when the documentation file is generated, SA1600, SA1633, IDE0073 [NET-cs1591] [SC-doc] [NET-ide0073].
- Python: Ruff `D1xx` docstring rules and CPY001 copyright notice [RUFF-rules].
- Elixir: `Credo.Check.Readability.ModuleDoc` (enabled by default), `Design.SkipTestWithoutComment` [CR-config].
- Haskell: `LANGUAGE` pragmas are comments lexically and are needed to compile [H2010-12].

### 7.3 Doc constructs split three ways

- **Code, executed:** Elixir attributes, Python docstrings. A comment scanner never sees them.
- **Comment to the lexer, code to the parser, executed:** Rust `///`.
- **Comment, executed by a separate runner:** Haskell Haddock with doctest; JSDoc under `deno test --doc`.
- **Comment, not executed, read by the compiler:** C# `///`; JSDoc in checked `.js`.

"No doc comments" therefore means a different mechanism and a different loss in each language. In four of the six, removing the doc construct can remove tests.

## 8. Prior art and the case against

### 8.1 Nearest to a ban

No organisation or widely cited style guide was found that bans comments outright. One web search and the sources below; absence is UNVERIFIED. The strongest positions found:

- Robert C. Martin, *Clean Code* p. 54, as quoted in a document he co-authored: "The proper use of comments is to compensate for our failure to express ourself in code... Comments are always failures" [DEBATE]. The book itself was not consulted. In his own blog: "every comment represents a failure to make the code self explanatory. I have advised programmers to consider comments as a last resort" [UB].
- Rob Pike: "I tend to err on the side of eliminating comments": clear code explains itself, comments are not checked by the compiler, comments clutter [PIKE] (read from a mirror, not an author-controlled host).
- Eclipse OpenBSW guideline: "**Try to avoid comments in source files.** Needing to write explanatory comments for a piece of code is usually an indication of lack of expressiveness" [OPENBSW].
- Linux kernel: "try to avoid putting comments inside a function body"; comments belong at the head of the function [LINUX].
- Biome issue #13179 asserts that "a growing number of teams" adopt "zero-comment" policies against AI-generated comments. It cites no team, and was not accepted as filed [B-13179].

All four published positions stop short of zero. Martin, in the same post: "nothing can be more helpful than a well written, well thought through, comment", about a case where "there was no good way for the code to be self documenting" [UB].

### 8.2 Strongest published arguments against

- John Ousterhout: "there is a lot of important information that simply cannot be expressed in code"; "missing comments are a much greater cause of lost productivity than erroneous or unhelpful comments"; "it is not possible to define interfaces and create abstractions without a lot of comments". Martin agreed on the last point for public APIs. He adds that the "always failures" line "stigmatizes writing comments" [DEBATE].
- Salvatore Sanfilippo: comments mostly explain "what you can't understand just from what the code does", often *why*, and lower "the cognitive load of the reader"; he classifies nine kinds found in Redis [ANTIREZ].
- The Elixir guide: code comments are "useful for marking improvements, leaving notes (for example, why you had to resort to a workaround due to a bug in a library)", and are recommended on private functions [EX-docs].
- Google review guidance: comments are for "information that the code itself can't possibly contain", chiefly why [GOOGLE-ENG]. Its TypeScript guide asks for an explanatory comment where a `catch` block does nothing and where an `any` lint warning is suppressed [GOOGLE-TS].
- Martin Fowler: calling code the primary documentation "is not saying that code is the only documentation" [FOWLER].
- PEP 8 concedes the cost side: "Comments that contradict the code are worse than no comments" [PEP8].

### 8.3 What this means for the decision record (inference, not sourced)

- The ban moves "why" into ADRs, a glossary and test names. None of the tools surveyed checks that a workaround in code still has a matching ADR, so the link is by convention.
- Tool directives with mandatory reasons keep a narrow channel for local "why". That is where prose will concentrate.
- A doc-construct ban costs more in ecosystems whose tooling consumes docs (section 7.2) than in superman's own TypeScript.

## 9. Tests run

All in a scratch directory outside the repository.

Sample `sample.ts`: hashbang; `/// <reference>`; a line comment; a JSDoc block; an inline block comment in a parameter list; a trailing line comment after a string containing `//`; regex literals `/https?:\/\//g` and ``/[/*]'"`/``; a template literal with `//` text and a block comment inside `${ }`; a nested template; a block comment after a division; a `biome-ignore` directive; a comment at end of file. Nine real comments. Sample `sample.tsx`: an attribute and JSX text containing `//` and an apostrophe, and one `{/* */}` comment.

| Tool | Result |
|---|---|
| Biome 2.6.11, JS plugin walking `childrenWithTokens()` and reading `leadingComments()`/`trailingComments()` | 10 of 10 comments, 0 false positives, exit 1 |
| Biome 2.6.4, same plugin | `TypeError: not a callable function`, reported as info, exit 0 |
| Biome 2.6.11, GritQL plugin with pattern `` `// $c` `` | no match, exit 0 |
| Deno 2.9.9, lint plugin using `context.sourceCode.getAllComments()` | 10 of 10 comments, 0 false positives |
| Archgate v0.61.0 `extractJsComments`, source copied from the tag | `.ts`: 5 correct, 3 false (`g;` after the first regex; a "block comment" opened inside the second regex that swallows a real one; template text), 4 real comments missed. `.tsx`: 0 of 1 |

Not tested: every non-TS/JS mechanism, the TypeScript scanner API, tree-sitter, ast-grep.

## 10. Sources

TS/JS
- [B-rules] https://biomejs.dev/linter/javascript/rules/
- [B-plugins] https://biomejs.dev/linter/plugins/
- [B-grit] https://biomejs.dev/reference/gritql/
- [B-jsplug] https://biomejs.dev/reference/javascript-plugins/#trivia-apis
- [B-supp] https://biomejs.dev/analyzer/suppressions/
- [B-changelog] https://raw.githubusercontent.com/biomejs/biome/main/packages/@biomejs/biome/CHANGELOG.md (section 2.6.9, PR #13195)
- [B-13179] https://github.com/biomejs/biome/issues/13179
- [B-10474] https://github.com/biomejs/biome/issues/10474
- [ESL-rules] https://eslint.org/docs/latest/rules/
- [ESL-custom] https://eslint.org/docs/latest/extend/custom-rules#accessing-comments
- [ESL-plugin] https://registry.npmjs.org/eslint-plugin-no-comments and https://api.npmjs.org/downloads/point/last-week/eslint-plugin-no-comments
- [D-lint] https://docs.deno.com/lint/
- [D-lintcli] https://docs.deno.com/runtime/reference/cli/lint/
- [D-plug] https://docs.deno.com/runtime/reference/lint_plugins/
- [D-dts] https://raw.githubusercontent.com/denoland/deno/v2.9.8/cli/tsc/dts/lib.deno.unstable.d.ts
- [D-fmt] https://docs.deno.com/runtime/reference/cli/fmt/
- [D-cov] https://docs.deno.com/runtime/reference/cli/coverage/
- [D-ts] https://docs.deno.com/runtime/fundamentals/typescript/
- [D-doc] https://docs.deno.com/runtime/reference/documentation/
- [TS-triple] https://www.typescriptlang.org/docs/handbook/triple-slash-directives.html
- [TS-jsintro] https://www.typescriptlang.org/docs/handbook/intro-to-js-ts.html
- [TS-39] https://www.typescriptlang.org/docs/handbook/release-notes/typescript-3-9.html
- [TS-jsdoc] https://www.typescriptlang.org/docs/handbook/jsdoc-supported-types.html
- [TS-strip] https://www.typescriptlang.org/tsconfig#stripInternal
- [TS-jsx] https://www.typescriptlang.org/tsconfig#jsxFactory
- [TS-jsxis] https://www.typescriptlang.org/tsconfig#jsxImportSource
- [TS-scanner] https://raw.githubusercontent.com/microsoft/TypeScript/v5.9.3/src/compiler/scanner.ts
- [V-cov] https://raw.githubusercontent.com/vitest-dev/vitest/main/docs/guide/coverage.md
- [V-env] https://raw.githubusercontent.com/vitest-dev/vitest/main/docs/guide/environment.md
- [ASTV8] https://raw.githubusercontent.com/AriPerkkio/ast-v8-to-istanbul/main/README.md
- [C8] https://raw.githubusercontent.com/bcoe/c8/main/README.md
- [NODE-test] https://raw.githubusercontent.com/nodejs/node/main/doc/api/test.md
- [STRYKER] https://raw.githubusercontent.com/stryker-mutator/stryker-js/master/docs/disable-mutants.md
- [ROLLUP] https://rollupjs.org/configuration-options/#treeshake-annotations
- [ESBUILD] https://esbuild.github.io/api/#legal-comments
- [ECMA426] https://tc39.es/ecma426/
- [VSCODE] https://raw.githubusercontent.com/microsoft/vscode-docs/main/docs/editing/codebasics.md (Folding)
- [ES-lex] https://tc39.es/ecma262/multipage/ecmascript-language-lexical-grammar.html
- [ES-B] https://tc39.es/ecma262/multipage/additional-ecmascript-features-for-web-browsers.html#sec-html-like-comments
- [JSX] https://raw.githubusercontent.com/facebook/jsx/main/index.html
- [AG-docs] https://cli.archgate.dev/llms-full.txt
- [AG-src] https://raw.githubusercontent.com/archgate/cli/v0.61.0/src/engine/js-parser.ts
- [AG-changelog] https://raw.githubusercontent.com/archgate/cli/main/CHANGELOG.md (0.43.0 `archgate-ignore`, 0.47.0 `ctx.ast`, 0.49.0 comment access)

Elixir
- [CR-config] https://raw.githubusercontent.com/rrrene/credo/master/.credo.exs
- [CR-comments] https://raw.githubusercontent.com/rrrene/credo/master/guides/configuration/config_comments.md
- [CR-tag] https://raw.githubusercontent.com/rrrene/credo/master/lib/credo/check/design/tag_helper.ex
- [CR-code] https://raw.githubusercontent.com/rrrene/credo/master/lib/credo/code.ex
- [CR-skip] https://raw.githubusercontent.com/rrrene/credo/master/lib/credo/check/design/skip_test_without_comment.ex
- [EX-code] https://raw.githubusercontent.com/elixir-lang/elixir/main/lib/elixir/lib/code.ex (`string_to_quoted_with_comments/2`)
- [EX-docs] https://raw.githubusercontent.com/elixir-lang/elixir/main/lib/elixir/pages/getting-started/writing-documentation.md
- [EX-doctest] https://raw.githubusercontent.com/elixir-lang/elixir/main/lib/ex_unit/lib/ex_unit/doc_test.ex
- [EX-syntax] https://raw.githubusercontent.com/elixir-lang/elixir/main/lib/elixir/pages/references/syntax-reference.md
- [EX-sigils] https://raw.githubusercontent.com/elixir-lang/elixir/main/lib/elixir/pages/getting-started/sigils.md
- [EX-bin] https://raw.githubusercontent.com/elixir-lang/elixir/main/lib/elixir/pages/getting-started/binaries-strings-and-charlists.md
- [EX-tok] https://raw.githubusercontent.com/elixir-lang/elixir/main/lib/elixir/src/elixir_tokenizer.erl
- [EX-format] https://raw.githubusercontent.com/elixir-lang/elixir/main/lib/mix/lib/mix/tasks/format.ex
- [SOBELOW] https://raw.githubusercontent.com/nccgroup/sobelow/master/README.md
- [EXCOV] https://raw.githubusercontent.com/parroty/excoveralls/master/README.md
- [STYLER] https://raw.githubusercontent.com/adobe/elixir-styler/main/README.md
- [MUEX] https://raw.githubusercontent.com/Oeditus/muex/HEAD/README.md

Rust
- [RS-comments] https://doc.rust-lang.org/reference/comments.html
- [RS-tokens] https://doc.rust-lang.org/reference/tokens.html
- [RS-shebang] https://raw.githubusercontent.com/rust-lang/reference/master/src/shebang.md
- [CL-lints] https://raw.githubusercontent.com/rust-lang/rust-clippy/master/clippy_lints/src/declared_lints.rs
- [CL-unsafe] https://raw.githubusercontent.com/rust-lang/rust-clippy/master/clippy_lints/src/undocumented_unsafe_blocks.rs
- [CL-panic] https://raw.githubusercontent.com/rust-lang/rust-clippy/master/clippy_lints/src/undocumented_may_panic_call.rs
- [CL-conf] https://raw.githubusercontent.com/rust-lang/rust-clippy/master/book/src/lint_configuration.md
- [RC-lints] https://doc.rust-lang.org/rustc/lints/listing/allowed-by-default.html and https://doc.rust-lang.org/rustc/lints/listing/warn-by-default.html
- [RD-doctest] https://doc.rust-lang.org/rustdoc/write-documentation/documentation-tests.html
- [DYL] https://raw.githubusercontent.com/trailofbits/dylint/master/README.md
- [RUSTFMT] https://raw.githubusercontent.com/rust-lang/rustfmt/master/README.md
- [MUTANTS] https://raw.githubusercontent.com/sourcefrog/cargo-mutants/main/book/src/attrs.md
- [LLVMCOV] https://raw.githubusercontent.com/taiki-e/cargo-llvm-cov/main/README.md
- [TARPAULIN] https://raw.githubusercontent.com/xd009642/tarpaulin/develop/README.md
- [GRCOV] https://raw.githubusercontent.com/mozilla/grcov/master/README.md
- [CBINDGEN] https://raw.githubusercontent.com/mozilla/cbindgen/master/docs.md

C#
- [CS-lex] https://raw.githubusercontent.com/dotnet/csharpstandard/draft-v8/standard/lexical-structure.md
- [CS-doc] https://raw.githubusercontent.com/dotnet/csharpstandard/draft-v8/standard/documentation-comments.md
- [CS-raw] https://raw.githubusercontent.com/dotnet/csharplang/main/proposals/csharp-11.0/raw-string-literal.md
- [CS-expr] https://raw.githubusercontent.com/dotnet/csharpstandard/draft-v8/standard/expressions.md (12.8.3)
- [RO-syntax] https://learn.microsoft.com/dotnet/csharp/roslyn-sdk/work-with-syntax
- [RO-kind] https://raw.githubusercontent.com/dotnet/roslyn/main/src/Compilers/CSharp/Portable/Syntax/SyntaxKind.cs
- [RO-docmode] https://raw.githubusercontent.com/dotnet/roslyn/main/src/Compilers/Core/Portable/DocumentationMode.cs
- [RO-gen] https://raw.githubusercontent.com/dotnet/roslyn/main/src/Compilers/Core/Portable/SourceGeneration/GeneratedCodeUtilities.cs
- [NET-config] https://learn.microsoft.com/dotnet/fundamentals/code-analysis/configuration-options#exclude-generated-code
- [NET-lang] https://learn.microsoft.com/dotnet/csharp/language-reference/compiler-options/language#nullable
- [NET-style] https://learn.microsoft.com/dotnet/fundamentals/code-analysis/style-rules/
- [NET-ide0073] https://learn.microsoft.com/dotnet/fundamentals/code-analysis/style-rules/ide0073
- [NET-xmldoc] https://learn.microsoft.com/dotnet/csharp/language-reference/xmldoc/
- [NET-props] https://learn.microsoft.com/dotnet/core/project-sdk/msbuild-props#generatedocumentationfile
- [NET-cs1591] https://learn.microsoft.com/dotnet/csharp/language-reference/compiler-messages/cs1591
- [NET-fba] https://learn.microsoft.com/dotnet/core/sdk/file-based-apps
- [SC-read] https://raw.githubusercontent.com/DotNetAnalyzers/StyleCopAnalyzers/master/documentation/ReadabilityRules.md (with LayoutRules.md and SpacingRules.md alongside)
- [SC-doc] https://raw.githubusercontent.com/DotNetAnalyzers/StyleCopAnalyzers/master/documentation/DocumentationRules.md
- [ROSL] https://raw.githubusercontent.com/dotnet/roslynator/main/src/Analyzers.xml
- [SONAR] https://raw.githubusercontent.com/SonarSource/sonar-dotnet/master/analyzers/rspec/cs/S125.html
- [STRYKERNET] https://raw.githubusercontent.com/stryker-mutator/stryker-net/master/docs/ignore-mutations.md
- [RESHARPER] https://www.jetbrains.com/help/resharper/Code_Analysis__Code_Inspections.html
- [CSHARPIER] https://raw.githubusercontent.com/belav/csharpier/main/docs/Ignore.md

Python
- [RUFF-rules] https://docs.astral.sh/ruff/rules/
- [RUFF-linter] https://docs.astral.sh/ruff/linter/#error-suppression
- [RUFF-fmt] https://docs.astral.sh/ruff/formatter/#format-suppression
- [RUFF-faq] https://docs.astral.sh/ruff/faq/#can-i-write-my-own-linter-plugins-for-ruff
- [F8-params] https://flake8.pycqa.org/en/latest/plugin-development/plugin-parameters.html
- [F8-noqa] https://flake8.pycqa.org/en/latest/user/violations.html
- [PL-msgs] https://raw.githubusercontent.com/pylint-dev/pylint/main/doc/user_guide/messages/messages_overview.rst
- [PL-custom] https://pylint.readthedocs.io/en/latest/development_guide/how_tos/custom_checkers.html
- [PL-ctl] https://pylint.readthedocs.io/en/latest/user_guide/messages/message_control.html
- [PY-lex] https://docs.python.org/3/reference/lexical_analysis.html
- [PY-compound] https://docs.python.org/3/reference/compound_stmts.html
- [PY-cmd] https://docs.python.org/3/using/cmdline.html#cmdoption-OO
- [PY-tok] https://docs.python.org/3/library/tokenize.html
- [PY-doctest] https://docs.python.org/3/library/doctest.html
- [PEP257] https://peps.python.org/pep-0257/
- [PEP263] https://peps.python.org/pep-0263/
- [PEP484] https://peps.python.org/pep-0484/
- [PEP701] https://peps.python.org/pep-0701/
- [PEP723] https://peps.python.org/pep-0723/
- [PEP8] https://peps.python.org/pep-0008/#comments
- [MYPY] https://mypy.readthedocs.io/en/stable/inline_config.html
- [PYRIGHT] https://raw.githubusercontent.com/microsoft/pyright/main/docs/comments.md
- [COVERAGE] https://coverage.readthedocs.io/en/latest/excluding.html
- [BLACK] https://raw.githubusercontent.com/psf/black/main/docs/usage_and_configuration/the_basics.md
- [ISORT] https://pycqa.github.io/isort/docs/configuration/action_comments.html
- [BANDIT] https://raw.githubusercontent.com/PyCQA/bandit/main/doc/source/config.rst
- [MUTMUT] https://raw.githubusercontent.com/boxed/mutmut/main/README.rst
- [SPHINX] https://www.sphinx-doc.org/en/master/usage/extensions/autodoc.html

Haskell
- [H2010-2] https://www.haskell.org/onlinereport/haskell2010/haskellch2.html (2.3)
- [H2010-10] https://www.haskell.org/onlinereport/haskell2010/haskellch10.html (10.4)
- [H2010-12] https://www.haskell.org/onlinereport/haskell2010/haskellch12.html
- [HL-readme] https://raw.githubusercontent.com/ndmitchell/hlint/master/README.md
- [HL-hints] https://raw.githubusercontent.com/ndmitchell/hlint/master/hints.md
- [HL-comment] https://raw.githubusercontent.com/ndmitchell/hlint/master/src/Hint/Comment.hs
- [GHC-pragmas] https://raw.githubusercontent.com/ghc/ghc/master/docs/users_guide/exts/pragmas.rst
- [GHC-using] https://raw.githubusercontent.com/ghc/ghc/master/docs/users_guide/using.rst (`-haddock`)
- [GHC-ann] https://raw.githubusercontent.com/ghc/ghc/master/compiler/GHC/Parser/Annotation.hs
- [GHC-th] https://raw.githubusercontent.com/ghc/ghc/master/docs/users_guide/exts/template_haskell.rst
- [HADDOCK] https://raw.githubusercontent.com/ghc/ghc/master/utils/haddock/doc/markup.rst
- [DOCTEST] https://raw.githubusercontent.com/sol/doctest/main/README.md
- [ORMOLU] https://raw.githubusercontent.com/tweag/ormolu/master/README.md
- [FOURMOLU] https://raw.githubusercontent.com/fourmolu/fourmolu/main/README.md
- [STACK] https://raw.githubusercontent.com/commercialhaskell/stack/master/doc/topics/scripts.md
- [CABAL] https://raw.githubusercontent.com/haskell/cabal/master/doc/cabal-commands.rst
- [LH] https://raw.githubusercontent.com/ucsd-progsys/liquidhaskell/develop/docs/mkDocs/docs/specifications.md

Cross-language
- [TS-nodes] `src/node-types.json` in tree-sitter/tree-sitter-typescript (`typescript/src/`), tree-sitter/tree-sitter-rust, tree-sitter/tree-sitter-python, tree-sitter/tree-sitter-c-sharp, tree-sitter/tree-sitter-haskell, elixir-lang/tree-sitter-elixir, each under https://raw.githubusercontent.com/
- [ASTGREP] https://ast-grep.github.io/reference/languages.html and https://ast-grep.github.io/guide/rule-config/atomic-rule.html#kind

Prior art
- [DEBATE] https://github.com/johnousterhout/aposd-vs-clean-code (README, section "Comments")
- [UB] https://blog.cleancoder.com/uncle-bob/2017/02/23/NecessaryComments.html
- [PIKE] https://doc.cat-v.org/bell_labs/pikestyle
- [OPENBSW] https://raw.githubusercontent.com/eclipse-openbsw/openbsw/main/doc/dev/guidelines/conventions/comments.rst
- [LINUX] https://www.kernel.org/doc/html/latest/process/coding-style.html#commenting
- [ANTIREZ] http://antirez.com/news/124
- [GOOGLE-ENG] https://google.github.io/eng-practices/review/reviewer/looking-for.html#comments
- [GOOGLE-TS] https://google.github.io/styleguide/tsguide.html#comments-documentation
- [FOWLER] https://martinfowler.com/bliki/CodeAsDocumentation.html

Where a rendered URL is given, the text was read from the same document's source in its repository (dotnet/docs, microsoft/TypeScript-Website, astral-sh/ruff, python/cpython, python/peps, rust-lang/reference, rust-lang/rust, PyCQA/flake8, pylint-dev/pylint, python/mypy, nedbat/coveragepy, PyCQA/isort, sphinx-doc/sphinx, torvalds/linux, google/eng-practices, rollup/rollup, ast-grep/ast-grep.github.io). The rendered anchors themselves were not opened and are UNVERIFIED as link targets.
