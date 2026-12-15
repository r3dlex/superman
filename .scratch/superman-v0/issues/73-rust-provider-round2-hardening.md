# 73: Harden Rust provider ownership and hidden-input scanning

**Milestone:** M7b

**What to build:** Close selection-miss gaps in the Rust affected provider across workspace package ownership and textual hidden-input scanning:

1. **Local target sources outside their package or non-`.rs`:** Track every package reported by `cargo metadata` (distinguishing workspace members, local non-member path dependencies, and vendored or registry packages) and force full selection when any local package target (`custom-build`, `proc-macro`, any target whose `src_path` is not owned by that package, or any target whose `src_path` does not end with `.rs`) has opaque, cross-package, or unscanned inputs.
2. **Excluded local path dependencies and vendored packages:** Own every package directory reported in `cargo metadata` by longest manifest-directory prefix. Changes inside a non-member package (excluded local path dependency or vendored published dependency) force full selection instead of falling through to a root package, while transitive reverse-dependency walks through non-member packages still select dependent workspace members without emitting per-crate commands for non-members. Scan only local packages for hidden inputs (skipping vendored copies of published crates), while still flagging standalone `Cargo.toml` files absent from `cargo metadata` as foreign manifests.
3. **Unrecognized include, path, and import forms:** Scan in strict linear time without catastrophic backtracking across whitespace and block or line comments around `!` in `include!`, `include_str!`, and `include_bytes!`; scan balanced `#[path = ...]` and `#[cfg_attr(...)]` attributes across whitespace, block or line comments, `]` inside raw strings, escaped strings, char literals, or comments, nested brackets, multiple `path =` arms, and unclosed attributes; detect bare or unclosed `include_str`, `include_bytes`, and `include` mentions outside readable macro calls; and detect `use` declarations that import or rename `include` even when comments contain semicolons.
4. **Non-`.rs` code inclusions:** Force full selection when `include!` or `#[path]` loads a file inside the crate whose path does not end with `.rs`, because the source scanner only reads `.rs` files.
5. **Repository-escaping paths in root-package workspaces:** Reject `".."`, `"../..."`, and absolute literal paths so a workspace-root package never claims inputs that climb outside the repository.

**Blocked by:** None

**Status:** resolved

**Kind:** behavior

**Protected-path follow-up:** None.

- [ ] Local packages (members and excluded path dependencies) force full on opaque targets (`custom-build`, `proc-macro`), targets whose source lies outside the package's owned directory (including paths climbing above the workspace root), and targets whose source does not end with `.rs`.
- [ ] Changes in excluded local path dependencies or vendored packages force full naming the owning non-member crate rather than narrowing to a root package; member changes walk through excluded dependencies to dependent members; excluded local path dependencies are scanned for hidden inputs while vendored sources are skipped; standalone `Cargo.toml` manifests outside `cargo metadata` still force full.
- [ ] Spaced and commented include macro calls, balanced multi-arm `#[cfg_attr(...)]` and commented `# /* c */ [path /* c */ = ...]` attributes (including `]` in strings/comments and unclosed attributes), bare include mentions, and `use` imports of `include` (including comments containing `;`) force full while ordinary prose and unrelated attributes narrow.
- [ ] `include!` and `#[path]` of non-`.rs` files inside a crate force full.
- [ ] Root-package includes with `../..`, `../../outside.txt`, or absolute paths force full, while relative paths staying inside the root package narrow.
- [ ] Typecheck, lint, archgate with zero prose comments, unit tests, Stryker mutation testing on `src/affected/rust.ts`, pre-commit, and G4/G8/G9 gates pass.
