import { expect, test } from "vitest";
import { createRustProvider } from "../src/affected/rust.ts";
import type { ProviderOutput } from "../src/affected/types.ts";
import { CORE_API_CLI_METADATA, WORKSPACE_ROOT } from "./fixtures/cargoMetadata.ts";
import { CARGO_VERSION } from "./fixtures/cargoVersion.ts";
import { affectedTestConfig } from "./support/affectedEnv.ts";
import { responderHost } from "./support/execHost.ts";

const FILES = [
  "Cargo.toml",
  "crates/api/Cargo.toml",
  "crates/api/src/lib.rs",
  "crates/api/macros/Cargo.toml",
  "crates/api/macros/src/lib.rs",
];

function affectedBy(path: string, typecheck: string[]): Promise<ProviderOutput> {
  const config = affectedTestConfig();
  const { host } = responderHost([
    [(call) => call.args.includes("--version"), { stdout: CARGO_VERSION.stdout }],
    [(call) => call.args.includes("metadata"), { stdout: CORE_API_CLI_METADATA.replaceAll(WORKSPACE_ROOT, "/repo") }],
  ]);
  return createRustProvider().affected({
    changed: [{ path, status: "M" }],
    base: "a".repeat(40),
    head: "b".repeat(40),
    repo: {
      root: "/repo",
      config: { ...config, gates: { ...config.gates, test: ["cargo", "test", "--workspace"], typecheck } },
      baseFiles: FILES,
      candidateFiles: FILES,
      host,
      env: {},
      readBlob: async () => "",
    },
  });
}

const CHECK_ALL = ["cargo", "check", "--workspace", "--all-targets"];

test("a file belongs to the innermost crate that holds it", async () => {
  const { targets } = await affectedBy("crates/api/macros/src/lib.rs", CHECK_ALL);
  expect(Object.fromEntries(targets.map((target) => [target.id, target.files]))).toMatchObject({
    "rust:api": ["crates/api/Cargo.toml", "crates/api/src/lib.rs"],
    "rust:api-macros": ["crates/api/macros/Cargo.toml", "crates/api/macros/src/lib.rs"],
  });
});

test("cargo test may leave out --all-targets, cargo check may not", async () => {
  const complete = await affectedBy("crates/api/src/lib.rs", CHECK_ALL);
  expect({ graph: complete.typecheckGraph.status, triggers: complete.forceFullTriggers }).toEqual({
    graph: "verified",
    triggers: [],
  });

  const partial = await affectedBy("crates/api/src/lib.rs", ["cargo", "check", "--workspace"]);
  expect(partial.typecheckGraph).toEqual({
    status: "unavailable",
    reason:
      "the configured full typecheck command builds no dev-dependency targets (no --all-targets), which a per-crate cargo check cannot reproduce",
  });
});
