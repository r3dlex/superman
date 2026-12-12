import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import type { DiffCollection } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import type { AffectedReceiptBlock, ChangedFile } from "../src/affected/types.ts";
import {
  BUILD_SCRIPT_METADATA,
  CORE_API_CLI_METADATA,
  CORE_API_CLI_NO_DEPS_METADATA,
  FEATURES_METADATA,
  PROC_MACRO_METADATA,
  SAME_NAME_METADATA,
  WORKSPACE_ROOT,
} from "./fixtures/cargoMetadata.ts";
import { affectedTestConfig, cleanAffectedEnv, inMemoryDiff } from "./support/affectedEnv.ts";
import { nodeHost } from "./support/execHost.ts";

/** The tracked files of the recorded workspace (test/fixtures/cargoMetadata.ts). */
const WORKSPACE_FILES = [
  "Cargo.lock",
  "Cargo.toml",
  "crates/api/Cargo.toml",
  "crates/api/macros/Cargo.toml",
  "crates/api/macros/src/lib.rs",
  "crates/api/src/lib.rs",
  "crates/cli/Cargo.toml",
  "crates/cli/src/main.rs",
  "crates/codegen/Cargo.toml",
  "crates/codegen/src/lib.rs",
  "crates/core/Cargo.toml",
  "crates/core/src/lib.rs",
  "crates/testkit/Cargo.toml",
  "crates/testkit/src/lib.rs",
  "examples/demo.rs",
];

/**
 * A fixture root holding a root `Cargo.toml`, with a fake `cargo` first on
 * PATH. Like the real tool, the fake refuses to run outside a directory with a
 * `Cargo.toml`; it answers exactly `cargo metadata --format-version 1 --locked` with
 * the recorded output, its workspace root rewritten to the fixture root, and
 * refuses any other argv.
 */
function fakeCargoWorkspace(recorded: string): { root: string; env: Record<string, string | undefined> } {
  const root = mkdtempSync(join(tmpdir(), "superman-affected-rust-"));
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\n");
  const bin = mkdtempSync(join(tmpdir(), "superman-fake-cargo-"));
  onTestFinished(() => {
    for (const dir of [root, bin]) rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(bin, "metadata.json"), `${recorded.replaceAll(WORKSPACE_ROOT, root)}\n`);
  const script = [
    "#!/bin/sh",
    "[ -f Cargo.toml ] || { echo 'error: could not find `Cargo.toml` in the current directory or any parent' >&2; exit 101; }",
    'if [ "$*" = "metadata --format-version 1 --locked" ]; then',
    `  exec cat '${join(bin, "metadata.json")}'`,
    "fi",
    'echo "fake cargo: unexpected argv: $*" >&2',
    "exit 101",
    "",
  ].join("\n");
  writeFileSync(join(bin, "cargo"), script, { mode: 0o755 });
  return { root, env: cleanAffectedEnv({ PATH: `${bin}:${process.env.PATH ?? ""}` }) };
}

type WorkspaceOptions = {
  files?: readonly string[];
  /** Blob contents by path; every other tracked file reads as empty. */
  sources?: Readonly<Record<string, string>>;
  /** Paths whose blob cannot be read. */
  unreadable?: readonly string[];
  /** A pre-commit diff of the index, as collectStagedDiff reports it. */
  staged?: boolean;
};

/**
 * An in-memory diff over the fixture files. Like Git, readBlob answers only
 * for the snapshot under test: the head commit, or for a staged diff the index,
 * whose blobs `git show :<path>` reads with the empty revision.
 */
function workspaceDiff(changedFiles: ChangedFile[], options: WorkspaceOptions = {}): DiffCollection {
  const diff = inMemoryDiff(changedFiles, options.files ?? WORKSPACE_FILES);
  const head = options.staged ? "STAGED" : diff.head;
  const snapshot = options.staged ? "" : head;
  return {
    ...diff,
    head,
    testedMergeSha: head,
    evaluatedSha: head,
    staged: options.staged ?? false,
    readBlob: async (revision, path) =>
      revision === snapshot && !options.unreadable?.includes(path) ? (options.sources?.[path] ?? "") : undefined,
  };
}

async function affectedFor(
  recorded: string,
  changedFiles: ChangedFile[],
  options: WorkspaceOptions & {
    config?: Record<string, unknown>;
    gates?: { test?: string[]; typecheck?: string[] };
  } = {},
): Promise<AffectedReceiptBlock> {
  const { root, env } = fakeCargoWorkspace(recorded);
  const config = affectedTestConfig(options.config);
  return evaluateChangeModel({
    root,
    config: { ...config, gates: { ...config.gates, ...options.gates } },
    diff: workspaceDiff(changedFiles, options),
    host: nodeHost(),
    env,
  });
}

/** The recorded metadata with one resolve edge removed: spec §16's "miss" fixture. */
function withoutEdge(recorded: string, dependent: string, dependency: string): string {
  const metadata = JSON.parse(recorded) as {
    packages: { id: string; name: string }[];
    resolve: { nodes: { id: string; dependencies: string[]; deps: { pkg: string }[] }[] };
  };
  const idOf = (name: string) => metadata.packages.find((pkg) => pkg.name === name)?.id;
  const node = metadata.resolve.nodes.find((entry) => entry.id === idOf(dependent));
  if (!node) throw new Error(`no recorded resolve node for ${dependent}`);
  node.dependencies = node.dependencies.filter((id) => id !== idOf(dependency));
  node.deps = node.deps.filter((dep) => dep.pkg !== idOf(dependency));
  return JSON.stringify(metadata);
}

function testSelection(model: AffectedReceiptBlock): Record<string, string[] | undefined> {
  return Object.fromEntries(model.targets.map((target) => [target.id, target.commands.test]));
}

/** A clean core change narrows to core and its reverse dependents api and cli. */
function expectCoreClosure(model: AffectedReceiptBlock): void {
  expect(model.mode).toBe("affected");
  expect(model.forceFull).toBeNull();
  expect(model.targets.map((target) => target.id)).toEqual(["rust:api", "rust:cli", "rust:core"]);
}

/** A provider error selects nothing itself and forces full selection, its first trigger naming the failure. */
function expectProviderError(model: AffectedReceiptBlock, failure: string): void {
  expect(model.mode).toBe("full");
  expect(model.targets).toEqual([]);
  expect(model.forceFull?.triggers[0]).toEqual({
    group: "provider-error",
    provider: "rust",
    reason: `provider rust failed: ${failure}`,
  });
}

describe("rust provider: recorded cargo metadata for core ← api ← cli (AC 1)", () => {
  test("a core change selects core and its reverse dependents api and cli with cargo test -p argv", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }]);

    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(model.providers).toEqual([
      { id: "rust", version: "superman 0.0.0", precision: "package", confidence: "exact", status: "ok" },
    ]);
    expect(testSelection(model)).toEqual({
      "rust:api": ["cargo", "test", "-p", "api@0.1.0"],
      "rust:cli": ["cargo", "test", "-p", "cli@0.1.0"],
      "rust:core": ["cargo", "test", "-p", "core@0.1.0"],
    });
    expect(model.targets.map((target) => [target.id, target.provider, target.reasons])).toEqual([
      ["rust:api", "rust", ["crates/core/src/lib.rs → rust:core → rust:api [normal, dev] (reverse-dependency)"]],
      [
        "rust:cli",
        "rust",
        ["crates/core/src/lib.rs → rust:core → rust:api [normal, dev] → rust:cli [normal] (reverse-dependency)"],
      ],
      ["rust:core", "rust", ["crates/core/src/lib.rs → rust:core (crate)"]],
    ]);
    expect(model.targets.find((target) => target.id === "rust:core")?.files).toEqual([
      "crates/core/Cargo.toml",
      "crates/core/src/lib.rs",
    ]);
  });

  test("a cli change selects only cli", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/cli/src/main.rs", status: "M" }]);

    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(testSelection(model)).toEqual({ "rust:cli": ["cargo", "test", "-p", "cli@0.1.0"] });
    expect(model.targets[0]?.reasons).toEqual(["crates/cli/src/main.rs → rust:cli (crate)"]);
    expect(model.targets[0]?.files).toEqual(["crates/cli/Cargo.toml", "crates/cli/src/main.rs"]);
  });

  test("a file belongs to the crate whose manifest directory is its longest prefix, not the enclosing crate", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/api/macros/src/lib.rs", status: "M" }]);

    expect(model.mode).toBe("affected");
    expect(model.targets.map((target) => [target.id, target.reasons])).toEqual([
      ["rust:api", ["crates/api/macros/src/lib.rs → rust:api-macros → rust:api [normal] (reverse-dependency)"]],
      ["rust:api-macros", ["crates/api/macros/src/lib.rs → rust:api-macros (crate)"]],
      [
        "rust:cli",
        ["crates/api/macros/src/lib.rs → rust:api-macros → rust:api [normal] → rust:cli [normal] (reverse-dependency)"],
      ],
    ]);
    expect(model.targets.map((target) => [target.id, target.files])).toEqual([
      ["rust:api", ["crates/api/Cargo.toml", "crates/api/src/lib.rs"]],
      ["rust:api-macros", ["crates/api/macros/Cargo.toml", "crates/api/macros/src/lib.rs"]],
      ["rust:cli", ["crates/cli/Cargo.toml", "crates/cli/src/main.rs"]],
    ]);
  });

  test("a file moved from core to cli selects the owners of both its old and new paths", async () => {
    const { root, env } = fakeCargoWorkspace(CORE_API_CLI_METADATA);
    const model = await evaluateChangeModel({
      root,
      config: affectedTestConfig(),
      diff: workspaceDiff([{ path: "crates/cli/src/moved.rs", status: "R", oldPath: "crates/core/src/moved.rs" }], {
        files: [...WORKSPACE_FILES, "crates/cli/src/moved.rs", "crates/core/src/moved.rs"],
      }),
      host: nodeHost(),
      env,
    });

    expect(model.mode).toBe("affected");
    expect(model.targets.map((target) => [target.id, target.reasons])).toEqual([
      [
        "rust:api",
        ["crates/core/src/moved.rs → rust:core → rust:api [normal, dev] (reverse-dependency, renamed-from)"],
      ],
      [
        "rust:cli",
        [
          "crates/cli/src/moved.rs → rust:cli (crate, renamed-to)",
          "crates/core/src/moved.rs → rust:core → rust:api [normal, dev] → rust:cli [normal] (reverse-dependency, renamed-from)",
        ],
      ],
      ["rust:core", ["crates/core/src/moved.rs → rust:core (crate, renamed-from)"]],
    ]);
  });

  test("a deleted core file still selects core and its reverse dependents, each reason tagged deleted", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/old.rs", status: "D" }]);

    expect(model.mode).toBe("affected");
    expect(model.targets.map((target) => [target.id, target.reasons])).toEqual([
      ["rust:api", ["crates/core/src/old.rs → rust:core → rust:api [normal, dev] (reverse-dependency, deleted)"]],
      [
        "rust:cli",
        [
          "crates/core/src/old.rs → rust:core → rust:api [normal, dev] → rust:cli [normal] (reverse-dependency, deleted)",
        ],
      ],
      ["rust:core", ["crates/core/src/old.rs → rust:core (crate, deleted)"]],
    ]);
    expect(model.targets.find((target) => target.id === "rust:core")?.files).toEqual([
      "crates/core/Cargo.toml",
      "crates/core/src/lib.rs",
      "crates/core/src/old.rs",
    ]);
  });
});

describe("rust provider: package specs that cannot be ambiguous (AC 1)", () => {
  test("a member sharing its name with a crates.io package is selected as name@version", async () => {
    const model = await affectedFor(
      SAME_NAME_METADATA,
      [{ path: "crates/static_assertions/src/lib.rs", status: "M" }],
      {
        files: [
          "Cargo.lock",
          "Cargo.toml",
          "crates/app/Cargo.toml",
          "crates/app/src/lib.rs",
          "crates/static_assertions/Cargo.toml",
          "crates/static_assertions/src/lib.rs",
        ],
      },
    );

    expect(model.mode).toBe("affected");
    expect(model.targets.map((target) => [target.id, target.commands.test, target.commands.typecheck])).toEqual([
      ["rust:app", ["cargo", "test", "-p", "app@0.1.0"], ["cargo", "check", "-p", "app@0.1.0", "--all-targets"]],
      [
        "rust:static_assertions",
        ["cargo", "test", "-p", "static_assertions@0.1.0"],
        ["cargo", "check", "-p", "static_assertions@0.1.0", "--all-targets"],
      ],
    ]);
  });
});

describe("rust provider: dev and build dependency edges (AC 2)", () => {
  test("a dev-dependency edge counts: a testkit change selects its dev dependents api and cli", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/testkit/src/lib.rs", status: "M" }]);

    expect(model.mode).toBe("affected");
    expect(model.targets.map((target) => [target.id, target.commands.test, target.reasons])).toEqual([
      [
        "rust:api",
        ["cargo", "test", "-p", "api@0.1.0"],
        ["crates/testkit/src/lib.rs → rust:testkit → rust:api [dev] (reverse-dependency)"],
      ],
      [
        "rust:cli",
        ["cargo", "test", "-p", "cli@0.1.0"],
        ["crates/testkit/src/lib.rs → rust:testkit → rust:cli [dev] (reverse-dependency)"],
      ],
      ["rust:testkit", ["cargo", "test", "-p", "testkit@0.1.0"], ["crates/testkit/src/lib.rs → rust:testkit (crate)"]],
    ]);
  });

  test("a build-dependency edge counts: a codegen change selects cli", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/codegen/src/lib.rs", status: "M" }]);

    expect(model.mode).toBe("affected");
    expect(testSelection(model)).toEqual({
      "rust:cli": ["cargo", "test", "-p", "cli@0.1.0"],
      "rust:codegen": ["cargo", "test", "-p", "codegen@0.1.0"],
    });
    expect(model.targets.map((target) => target.reasons)).toEqual([
      ["crates/codegen/src/lib.rs → rust:codegen → rust:cli [build] (reverse-dependency)"],
      ["crates/codegen/src/lib.rs → rust:codegen (crate)"],
    ]);
  });

  test("miss fixtures: removing the recorded api → testkit dev edge or cli → codegen build edge changes the selection", async () => {
    const withoutDev = await affectedFor(withoutEdge(CORE_API_CLI_METADATA, "api", "testkit"), [
      { path: "crates/testkit/src/lib.rs", status: "M" },
    ]);
    const withoutBuild = await affectedFor(withoutEdge(CORE_API_CLI_METADATA, "cli", "codegen"), [
      { path: "crates/codegen/src/lib.rs", status: "M" },
    ]);

    expect(withoutDev.mode).toBe("affected");
    expect(withoutDev.targets.map((target) => target.id)).toEqual(["rust:cli", "rust:testkit"]);
    expect(withoutBuild.mode).toBe("affected");
    expect(withoutBuild.targets.map((target) => target.id)).toEqual(["rust:codegen"]);
  });
});

describe("rust provider: paths outside every workspace member (AC 3)", () => {
  const changed: ChangedFile[] = [
    { path: "crates/core/src/lib.rs", status: "M" },
    { path: "examples/demo.rs", status: "M" },
  ];

  test("a file under examples/ outside any package is unclaimed and forces full selection", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, changed);

    expect(model.mode).toBe("full");
    expect(model.forceFull).toEqual({
      group: "unclaimed",
      file: "examples/demo.rs",
      reason: "unclaimed non-ignored input: examples/demo.rs",
      triggers: [
        { group: "unclaimed", file: "examples/demo.rs", reason: "unclaimed non-ignored input: examples/demo.rs" },
      ],
    });
    expect(model.targets.map((target) => target.id)).toEqual(["rust:api", "rust:cli", "rust:core"]);
  });

  test("the same unclaimed file stays in affected mode when affected.ignore covers it", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, changed, {
      config: { ignore: ["docs/**", ".scratch/**", "examples/**"] },
    });

    expectCoreClosure(model);
  });
});

describe("rust provider: complete-crate typecheck from the same package graph (AC 4)", () => {
  test("a core change typechecks core and its reverse dependents with cargo check -p <crate> --all-targets", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }]);

    expect(model.mode).toBe("affected");
    expect(Object.fromEntries(model.targets.map((target) => [target.id, target.commands.typecheck]))).toEqual({
      "rust:api": ["cargo", "check", "-p", "api@0.1.0", "--all-targets"],
      "rust:cli": ["cargo", "check", "-p", "cli@0.1.0", "--all-targets"],
      "rust:core": ["cargo", "check", "-p", "core@0.1.0", "--all-targets"],
    });
    expect(model.typecheckFallback).toBeNull();
  });

  // Cargo still reads the legacy extension-less .cargo/config when no config.toml exists.
  test.each([".cargo/config.toml", ".cargo/config"])(
    "a %s change is cargo configuration ambiguity: full selection and the configured full typecheck",
    async (config) => {
      const model = await affectedFor(
        CORE_API_CLI_METADATA,
        [
          { path: config, status: "M" },
          { path: "crates/core/src/lib.rs", status: "M" },
        ],
        { files: [...WORKSPACE_FILES, config] },
      );

      const reason = `root build or compiler config changed: ${config}`;
      expect(model.mode).toBe("full");
      expect(model.forceFull).toEqual({
        group: "root-build",
        file: config,
        reason,
        triggers: [{ group: "root-build", file: config, reason }],
      });
      expect(model.typecheckFallback).toEqual({ reason, command: affectedTestConfig().gates.typecheck });
    },
  );
});

describe("rust provider: the narrowed commands repeat the configured full cargo gates (AC 4)", () => {
  test("profile, target and lockfile flags of cargo test and cargo check gates are carried verbatim", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/cli/src/main.rs", status: "M" }], {
      gates: {
        test: [
          "cargo",
          "test",
          "--workspace",
          "--release",
          "--locked",
          "--frozen",
          "--offline",
          "--target=x86_64-unknown-linux-gnu",
          "--profile=ci",
        ],
        typecheck: ["cargo", "check", "--all", "--all-targets", "--release"],
      },
    });

    expect(model.mode).toBe("affected");
    expect(model.targets.map((target) => target.commands)).toEqual([
      {
        test: [
          "cargo",
          "test",
          "-p",
          "cli@0.1.0",
          "--release",
          "--locked",
          "--frozen",
          "--offline",
          "--target=x86_64-unknown-linux-gnu",
          "--profile=ci",
        ],
        typecheck: ["cargo", "check", "-p", "cli@0.1.0", "--all-targets", "--release"],
      },
    ]);
  });

  test("a feature flag or another subcommand in a full cargo gate cannot be reproduced per crate: full selection", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/cli/src/main.rs", status: "M" }], {
      gates: {
        test: ["cargo", "test", "--workspace", "--all-features"],
        typecheck: ["cargo", "clippy", "--workspace"],
      },
    });

    const reason = (text: string) => ({ group: "unknown-ownership", provider: "rust", reason: text });
    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      reason("the configured full test command passes --all-features, which a per-crate cargo test cannot reproduce"),
      reason("the configured full typecheck command runs cargo clippy, which a per-crate cargo check cannot reproduce"),
    ]);
    expect(model.targets.map((target) => target.commands)).toEqual([
      {
        test: ["cargo", "test", "-p", "cli@0.1.0", "--all-features"],
        typecheck: ["cargo", "check", "-p", "cli@0.1.0", "--all-targets"],
      },
    ]);
  });
});

describe("rust provider: missing graph evidence forces all required targets (AC 6)", () => {
  test("a failing cargo metadata run is a provider error: full selection and the configured full typecheck", async () => {
    const { root, env } = fakeCargoWorkspace(CORE_API_CLI_METADATA);
    unlinkSync(join(root, "Cargo.toml"));
    const model = await evaluateChangeModel({
      root,
      config: affectedTestConfig(),
      diff: workspaceDiff([{ path: "crates/core/src/lib.rs", status: "M" }]),
      host: nodeHost(),
      env,
    });

    const error =
      "command failed (101): cargo metadata --format-version 1 --locked\n" +
      "error: could not find `Cargo.toml` in the current directory or any parent";
    const reason = `provider rust failed: ${error}`;
    expect(model.mode).toBe("full");
    expect(model.targets).toEqual([]);
    expect(model.providers).toEqual([
      {
        id: "rust",
        version: "superman 0.0.0",
        precision: "project",
        confidence: "heuristic",
        status: "error",
        error,
      },
    ]);
    expect(model.forceFull?.triggers[0]).toEqual({ group: "provider-error", provider: "rust", reason });
    expect(model.typecheckFallback).toEqual({ reason, command: affectedTestConfig().gates.typecheck });
  });

  test("metadata without a resolve graph, as cargo emits for --no-deps, forces full selection naming the missing graph", async () => {
    const model = await affectedFor(CORE_API_CLI_NO_DEPS_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }]);

    expectProviderError(model, "cargo metadata reported no resolve graph");
  });
});

describe("rust provider: member feature requests force full selection (AC 6)", () => {
  const featureFiles = [
    "Cargo.lock",
    "Cargo.toml",
    "crates/api/Cargo.toml",
    "crates/api/src/lib.rs",
    "crates/cli/Cargo.toml",
    "crates/cli/src/main.rs",
    "crates/core/Cargo.toml",
    "crates/core/src/lib.rs",
    "vendor/extlib/Cargo.toml",
    "vendor/extlib/src/lib.rs",
  ];

  test("members requesting non-default features of another member force full tests and typecheck", async () => {
    const model = await affectedFor(FEATURES_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: featureFiles,
    });

    const api =
      "workspace member api requests non-default features of member core, so per-crate commands cannot match the full run's feature unification";
    const cli =
      "workspace member cli requests non-default features of member core, so per-crate commands cannot match the full run's feature unification";
    expect(model.mode).toBe("full");
    expect(model.forceFull).toEqual({
      group: "unknown-ownership",
      provider: "rust",
      reason: api,
      triggers: [
        { group: "unknown-ownership", provider: "rust", reason: api },
        { group: "unknown-ownership", provider: "rust", reason: cli },
      ],
    });
    expect(model.typecheckFallback).toEqual({ reason: api, command: affectedTestConfig().gates.typecheck });
    expect(model.targets.map((target) => target.id)).toEqual(["rust:api", "rust:cli", "rust:core"]);
  });

  test("a change no member claims leaves the workspace refusals out: an ignored docs change stays affected", async () => {
    const model = await affectedFor(FEATURES_METADATA, [{ path: "docs/guide.md", status: "M" }], {
      files: [...featureFiles, "docs/guide.md"],
    });

    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(model.targets).toEqual([]);
    expect(model.providers).toEqual([
      { id: "rust", version: "superman 0.0.0", precision: "package", confidence: "exact", status: "ok" },
    ]);
  });
});

describe("rust provider: a build-script member forces full selection (AC 6)", () => {
  test("a claimed change in a workspace whose cli member has build.rs forces full tests and typecheck", async () => {
    const model = await affectedFor(BUILD_SCRIPT_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: [
        "Cargo.lock",
        "Cargo.toml",
        "crates/cli/Cargo.toml",
        "crates/cli/build.rs",
        "crates/cli/src/main.rs",
        "crates/core/Cargo.toml",
        "crates/core/src/lib.rs",
      ],
    });

    const reason = "workspace member cli has a build script, whose inputs cargo metadata does not show";
    expect(model.mode).toBe("full");
    expect(model.forceFull).toEqual({
      group: "unknown-ownership",
      file: "crates/cli/build.rs",
      provider: "rust",
      reason,
      triggers: [{ group: "unknown-ownership", file: "crates/cli/build.rs", provider: "rust", reason }],
    });
    expect(model.typecheckFallback).toEqual({ reason, command: affectedTestConfig().gates.typecheck });
    expect(model.targets.map((target) => target.id)).toEqual(["rust:cli", "rust:core"]);
  });
});

describe("rust provider: proc macros force full selection unless reviewed input-free (AC 6)", () => {
  const procMacroFiles = ["Cargo.lock", "Cargo.toml"].concat(
    ["macros", "errs", "ser", "traits", "other"].flatMap((name) => [
      `crates/${name}/Cargo.toml`,
      `crates/${name}/src/lib.rs`,
    ]),
  );
  const otherChange = [{ path: "crates/other/src/lib.rs", status: "M" as const }];
  const memberMacro = {
    group: "unknown-ownership",
    file: "crates/macros/src/lib.rs",
    provider: "rust",
    reason: "workspace member macros is a proc macro, whose expansion may read inputs cargo metadata does not show",
  };
  const offList = (spec: string) => ({
    group: "unknown-ownership",
    provider: "rust",
    reason: `dependency ${spec} is a proc macro off the reviewed input-free list, so its expansion may read inputs cargo metadata does not show`,
  });

  test("a member proc macro and the crates.io async-trait force full; serde_derive and thiserror-impl are on the list", async () => {
    const model = await affectedFor(PROC_MACRO_METADATA, otherChange, { files: procMacroFiles });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([offList("async-trait@0.1.89"), memberMacro]);
    expect(model.targets.map((target) => target.id)).toEqual(["rust:other"]);
  });

  test("miss fixture: the listed names from another source than crates.io force full", async () => {
    const metadata = JSON.parse(PROC_MACRO_METADATA) as { packages: { name: string; source: string | null }[] };
    for (const pkg of metadata.packages) {
      if (pkg.name === "serde_derive" || pkg.name === "thiserror-impl")
        pkg.source = "registry+https://mirror.example/index";
    }
    const model = await affectedFor(JSON.stringify(metadata), otherChange, { files: procMacroFiles });

    expect(model.forceFull?.triggers).toEqual([
      offList("async-trait@0.1.89"),
      offList("serde_derive@1.0.229"),
      offList("thiserror-impl@2.0.18"),
      memberMacro,
    ]);
  });
});

describe("rust provider: hidden source inputs force full selection (AC 6)", () => {
  test("external input: codegen's include_str! of a file in core's directory forces full on a change to that file", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/schema.json", status: "M" }], {
      files: [...WORKSPACE_FILES, "crates/core/schema.json"],
      sources: { "crates/codegen/src/lib.rs": 'pub const SCHEMA: &str = include_str!("../../core/schema.json");\n' },
    });

    const reason =
      'crates/codegen/src/lib.rs reads "../../core/schema.json", which is not a literal path inside crate codegen';
    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      { group: "unknown-ownership", file: "crates/codegen/src/lib.rs", provider: "rust", reason },
    ]);
    expect(model.targets.map((target) => target.id)).toEqual(["rust:api", "rust:cli", "rust:core"]);
  });

  test("a file under api's directory that the nested api-macros crate owns is outside api: api's include_str! of it forces full", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/api/macros/x.txt", status: "M" }], {
      files: [...WORKSPACE_FILES, "crates/api/macros/x.txt"],
      sources: { "crates/api/src/lib.rs": 'pub const X: &str = include_str!("../macros/x.txt");\n' },
    });

    const reason = 'crates/api/src/lib.rs reads "../macros/x.txt", which is not a literal path inside crate api';
    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      { group: "unknown-ownership", file: "crates/api/src/lib.rs", provider: "rust", reason },
    ]);
  });

  test("every include!, include_str!, include_bytes! or #[path] that is not one plain literal inside its crate forces full", async () => {
    const lib = [
      'pub const A: &str = include_str!("data.txt");',
      'pub const B: &[u8] = include_bytes! ( "/etc/passwd" );',
      'include!(concat!(env!("OUT_DIR"), "/gen.rs"));',
      'pub const C: &str = include_str!("\\x2e\\x2e/secret.txt");',
      'pub const D: &str = include_str!("a.txt", "b");',
      '#[path = "inner.rs"]',
      "mod inner;",
      '#[path="../../api/src/shared.rs"]',
      "mod shared;",
      '#[path = "/abs/x.rs"]',
      "mod abs;",
      "",
    ].join("\n");
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: [...WORKSPACE_FILES, "crates/core/README.md"],
      sources: {
        "crates/core/src/lib.rs": lib,
        "crates/core/README.md": 'include_str!("../../../outside.txt")\n',
        "examples/demo.rs": 'const X: &str = include_str!("../outside.txt");\n',
      },
    });

    const hidden = (arg: string) => ({
      group: "unknown-ownership",
      file: "crates/core/src/lib.rs",
      provider: "rust",
      reason: `crates/core/src/lib.rs reads ${arg}, which is not a literal path inside crate core`,
    });
    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      hidden('"../../api/src/shared.rs"'),
      hidden('"/abs/x.rs"'),
      hidden('"/etc/passwd"'),
      hidden('"\\x2e\\x2e/secret.txt"'),
      hidden('"a.txt", "b"'),
      hidden('concat!(env!("OUT_DIR"'),
    ]);
  });

  test("the bracket and brace macro forms, a spaced #[ path ] and a #[cfg_attr(..., path = ...)] are inputs too", async () => {
    const lib = [
      'pub const E: &str = include_str!["../../../e.txt"];',
      'pub const F: &str = include_str!{"../../../f.txt"};',
      'pub const D: &str = include_str!["data.txt"];',
      '#[ path = "../../../g.rs" ]',
      "mod g;",
      '#[cfg_attr(unix, path = "../../../h.rs")]',
      "mod h;",
      '#[ cfg_attr (unix, path= "../../../i.rs")]',
      "mod i;",
      '#[cfg_attr(unix, path = "inner.rs")]',
      "mod inner;",
      "",
    ].join("\n");
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      sources: { "crates/core/src/lib.rs": lib },
    });

    const hidden = (arg: string) => ({
      group: "unknown-ownership",
      file: "crates/core/src/lib.rs",
      provider: "rust",
      reason: `crates/core/src/lib.rs reads "../../../${arg}", which is not a literal path inside crate core`,
    });
    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual(["e.txt", "f.txt", "g.rs", "h.rs", "i.rs"].map(hidden));
  });

  test("a member source that cannot be read is missing input evidence: a provider error forces full", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      unreadable: ["crates/api/src/lib.rs"],
    });

    expectProviderError(model, "cannot read crates/api/src/lib.rs to scan its inputs");
  });

  test("a staged pre-commit diff scans the index blobs, so a clean staged change still narrows", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      staged: true,
    });

    expectCoreClosure(model);
  });
});
