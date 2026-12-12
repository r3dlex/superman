/**
 * `cargo --version` output, recorded once from the real tools (spec §16).
 *
 * CARGO_VERSION: Homebrew cargo 1.100.1. CARGO_VERSION_MISSING_TOOLCHAIN: the
 * rustup 1.29.3 cargo proxy in a directory whose rust-toolchain.toml pins a
 * toolchain that is not installed (exit 1); the directory is rewritten to
 * /__WORKSPACE__, the fixture root.
 */
export const CARGO_VERSION = { code: 0, stdout: "cargo 1.100.1 (3acc79c0c 2026-11-05) (Homebrew)\n", stderr: "" };

export const CARGO_VERSION_MISSING_TOOLCHAIN = {
  code: 1,
  stdout: "",
  stderr:
    "error: custom toolchain 'superman-missing-toolchain' specified in override file '/__WORKSPACE__/rust-toolchain.toml' is not installed\n",
};
