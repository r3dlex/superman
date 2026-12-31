import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import type { DiffCollection } from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import { resolveProviders } from "../src/affected/providers.ts";
import type { AffectedProvider, AffectedReceiptBlock, ChangedFile, ProviderOutput } from "../src/affected/types.ts";
import type { ExecHost } from "../src/exec.ts";
import { RELEASE_VERSION } from "../src/version.ts";
import {
  BUILD_SCRIPT_METADATA,
  CORE_API_CLI_METADATA,
  CORE_API_CLI_NO_DEPS_METADATA,
  DEV_CHECK_METADATA,
  DEV_FEATURES_METADATA,
  DEV_TABLE_REQUEST_METADATA,
  EXCLUDED_OPAQUE_METADATA,
  EXCLUDED_PATH_METADATA,
  MEMBER_FEATURES_METADATA,
  NAMED_REQUEST_METADATA,
  OUTSIDE_TARGET_METADATA,
  PROC_MACRO_METADATA,
  REGISTRY_FEATURES_METADATA,
  ROOT_PACKAGE_METADATA,
  SAME_EXTERN_METADATA,
  SAME_NAME_METADATA,
  VENDORED_METADATA,
  WORKSPACE_ROOT,
} from "./fixtures/cargoMetadata.ts";
import { CARGO_VERSION, CARGO_VERSION_MISSING_TOOLCHAIN } from "./fixtures/cargoVersion.ts";
import { affectedTestConfig, inMemoryDiff } from "./support/affectedEnv.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";
import { cpuElapsedMs, isUnderStryker, scaledTimingBudgetMs } from "./support/timingBudget.ts";

const CARGO_GATES = {
  test: ["cargo", "test", "--workspace"],
  typecheck: ["cargo", "check", "--workspace", "--all-targets"],
};

const CARGO_VERSION_TEXT = "cargo 1.100.1 (3acc79c0c 2026-11-05) (Homebrew)";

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

function fakeCargoWorkspace(
  recorded: string,
  probe: { code: number; stdout: string; stderr: string } = CARGO_VERSION,
): { root: string; env: Record<string, string | undefined> } {
  const root = mkdtempSync(join(tmpdir(), "superman-affected-rust-"));
  writeFileSync(join(root, "Cargo.toml"), "[workspace]\n");
  const bin = mkdtempSync(join(tmpdir(), "superman-fake-cargo-"));
  onTestFinished(() => {
    for (const dir of [root, bin]) rmSync(dir, { recursive: true, force: true });
  });
  writeFileSync(join(bin, "metadata.json"), `${recorded.replaceAll(WORKSPACE_ROOT, root)}\n`);
  writeFileSync(join(bin, "version.out"), probe.stdout);
  writeFileSync(join(bin, "version.err"), probe.stderr.replaceAll(WORKSPACE_ROOT, root));
  const script = [
    "#!/bin/sh",
    'if [ "$*" = "--version" ]; then',
    `  cat '${join(bin, "version.out")}'; cat '${join(bin, "version.err")}' >&2; exit ${probe.code}`,
    "fi",
    "[ -f Cargo.toml ] || { echo 'error: could not find `Cargo.toml` in the current directory or any parent' >&2; exit 101; }",
    'if [ "$*" = "metadata --format-version 1 --locked" ]; then',
    `  exec cat '${join(bin, "metadata.json")}'`,
    "fi",
    'echo "fake cargo: unexpected argv: $*" >&2',
    "exit 101",
    "",
  ].join("\n");
  writeFileSync(join(bin, "cargo"), script, { mode: 0o755 });
  return { root, env: { PATH: `${bin}:${process.env.PATH ?? ""}` } };
}

type WorkspaceOptions = {
  files?: readonly string[];
  sources?: Readonly<Record<string, string>>;
  unreadable?: readonly string[];
  staged?: boolean;
};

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
    gates?: { test?: string[]; typecheck?: string[] | string[][] };
    providers?: AffectedProvider[];
    host?: ExecHost;
    root?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): Promise<AffectedReceiptBlock> {
  const host =
    options.host ??
    responderHost([
      [
        (call) => call.program === "cargo" && call.args.join(" ") === "--version",
        { status: CARGO_VERSION.code, stdout: CARGO_VERSION.stdout, stderr: CARGO_VERSION.stderr },
      ],
      [
        (call) => call.program === "cargo" && call.args.join(" ") === "metadata --format-version 1 --locked",
        { status: 0, stdout: `${recorded}\n` },
      ],
      [(call) => call.program === "cargo", { status: 101, stderr: "fake cargo: unexpected argv\n" }],
    ]).host;
  const config = affectedTestConfig(options.config);
  return evaluateChangeModel({
    root: options.root ?? WORKSPACE_ROOT,
    config: { ...config, gates: { ...config.gates, ...CARGO_GATES, ...options.gates } },
    diff: workspaceDiff(changedFiles, options),
    host,
    env: options.env,
    providers: options.providers,
  });
}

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

function fromOtherRegistry(recorded: string, names: readonly string[]): string {
  const metadata = JSON.parse(recorded) as { packages: { name: string; source: string | null }[] };
  for (const pkg of metadata.packages.filter((entry) => names.includes(entry.name))) {
    pkg.source = "registry+https://registry.example/index";
  }
  return JSON.stringify(metadata);
}

function withRootPackage(recorded: string, name: string, rootOnly = false): string {
  const metadata = JSON.parse(recorded) as {
    workspace_root: string;
    workspace_members: string[];
    packages: { id: string; name: string; manifest_path: string }[];
  };
  const pkg = metadata.packages.find((entry) => entry.name === name) as {
    id: string;
    manifest_path: string;
  };
  pkg.manifest_path = `${metadata.workspace_root}/Cargo.toml`;
  if (rootOnly) metadata.workspace_members = [pkg.id];
  return JSON.stringify(metadata);
}

function withDependencyBuildScript(recorded: string, name: string, source: string | null): string {
  const metadata = JSON.parse(recorded) as {
    workspace_root: string;
    workspace_members: string[];
    packages: { id: string; name: string; source: string | null; targets: { kind: string[]; src_path: string }[] }[];
  };
  const pkg = metadata.packages.find((entry) => entry.name === name) as {
    id: string;
    source: string | null;
    targets: { kind: string[]; src_path: string }[];
  };
  metadata.workspace_members = metadata.workspace_members.filter((id) => id !== pkg.id);
  pkg.source = source;
  pkg.targets.push({ kind: ["custom-build"], src_path: `${metadata.workspace_root}/crates/${name}/build.rs` });
  return JSON.stringify(metadata);
}

function testSelection(model: AffectedReceiptBlock): Record<string, string[] | undefined> {
  return Object.fromEntries(model.targets.map((target) => [target.id, target.commands.test]));
}

function expectNarrowedTo(model: AffectedReceiptBlock, ids: readonly string[]): void {
  expect(model.mode).toBe("affected");
  expect(model.forceFull).toBeNull();
  expect(model.targets.map((target) => target.id)).toEqual(ids);
}

function rustTrigger(reason: string, file?: string) {
  return { group: "unknown-ownership", ...(file === undefined ? {} : { file }), provider: "rust", reason };
}

function expectCoreClosure(model: AffectedReceiptBlock): void {
  expectNarrowedTo(model, ["rust:api", "rust:cli", "rust:core"]);
}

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
    const { root, env } = fakeCargoWorkspace(CORE_API_CLI_METADATA);
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      root,
      env,
      host: nodeHost(),
    });

    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(model.providers).toEqual([
      { id: "rust", version: CARGO_VERSION_TEXT, precision: "package", confidence: "exact", status: "ok" },
    ]);
    expect(testSelection(model)).toEqual({
      "rust:api": ["cargo", "test", "-p", "api@0.1.0"],
      "rust:cli": ["cargo", "test", "-p", "cli@0.1.0"],
      "rust:core": ["cargo", "test", "-p", "core@0.1.0"],
    });
    expect(model.targets.map((target) => [target.id, target.provider, target.reasons])).toEqual([
      ["rust:api", "rust", ["crates/core/src/lib.rs → rust:core → rust:api (reverse-dependency)"]],
      ["rust:cli", "rust", ["crates/core/src/lib.rs → rust:core → rust:api → rust:cli (reverse-dependency)"]],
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
      ["rust:api", ["crates/api/macros/src/lib.rs → rust:api-macros → rust:api (reverse-dependency)"]],
      ["rust:api-macros", ["crates/api/macros/src/lib.rs → rust:api-macros (crate)"]],
      ["rust:cli", ["crates/api/macros/src/lib.rs → rust:api-macros → rust:api → rust:cli (reverse-dependency)"]],
    ]);
    expect(model.targets.map((target) => [target.id, target.files])).toEqual([
      ["rust:api", ["crates/api/Cargo.toml", "crates/api/src/lib.rs"]],
      ["rust:api-macros", ["crates/api/macros/Cargo.toml", "crates/api/macros/src/lib.rs"]],
      ["rust:cli", ["crates/cli/Cargo.toml", "crates/cli/src/main.rs"]],
    ]);
  });

  test("the workspace-root package owns files no nested member owns: a single-crate workspace narrows to it", async () => {
    const model = await affectedFor(
      withRootPackage(CORE_API_CLI_METADATA, "core", true),
      [{ path: "src/lib.rs", status: "M" }],
      { files: ["Cargo.lock", "Cargo.toml", "src/lib.rs"] },
    );

    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(model.targets.map((target) => target.id)).toEqual(["rust:core"]);
    expect(testSelection(model)).toEqual({ "rust:core": ["cargo", "test", "-p", "core@0.1.0"] });
  });

  test("a Cargo manifest outside every workspace member forces full selection", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/api/nested/Cargo.toml", status: "M" }], {
      files: [...WORKSPACE_FILES, "crates/api/nested/Cargo.toml"],
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toContainEqual({
      group: "unknown-ownership",
      provider: "rust",
      file: "crates/api/nested/Cargo.toml",
      reason:
        "crates/api/nested/Cargo.toml is a Cargo manifest outside every workspace member, so its packages are not in the selected graph",
    });
  });

  test("a file moved from core to cli selects the owners of both its old and new paths", async () => {
    const model = await affectedFor(
      CORE_API_CLI_METADATA,
      [{ path: "crates/cli/src/moved.rs", status: "R", oldPath: "crates/core/src/moved.rs" }],
      { files: [...WORKSPACE_FILES, "crates/cli/src/moved.rs", "crates/core/src/moved.rs"] },
    );

    expect(model.mode).toBe("affected");
    expect(model.targets.map((target) => [target.id, target.reasons])).toEqual([
      ["rust:api", ["crates/core/src/moved.rs → rust:core → rust:api (reverse-dependency, renamed-from)"]],
      [
        "rust:cli",
        [
          "crates/cli/src/moved.rs → rust:cli (crate, renamed-to)",
          "crates/core/src/moved.rs → rust:core → rust:api → rust:cli (reverse-dependency, renamed-from)",
        ],
      ],
      ["rust:core", ["crates/core/src/moved.rs → rust:core (crate, renamed-from)"]],
    ]);
  });

  test("a deleted core file still selects core and its reverse dependents, each reason tagged deleted", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/old.rs", status: "D" }]);

    expect(model.mode).toBe("affected");
    expect(model.targets.map((target) => [target.id, target.reasons])).toEqual([
      ["rust:api", ["crates/core/src/old.rs → rust:core → rust:api (reverse-dependency, deleted)"]],
      ["rust:cli", ["crates/core/src/old.rs → rust:core → rust:api → rust:cli (reverse-dependency, deleted)"]],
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
        ["crates/testkit/src/lib.rs → rust:testkit → rust:api (reverse-dependency)"],
      ],
      [
        "rust:cli",
        ["cargo", "test", "-p", "cli@0.1.0"],
        ["crates/testkit/src/lib.rs → rust:testkit → rust:cli (reverse-dependency)"],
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
      ["crates/codegen/src/lib.rs → rust:codegen → rust:cli (reverse-dependency)"],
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

describe("rust provider: a root package owns every path no deeper package owns (AC 1, AC 3)", () => {
  const files = [
    "Cargo.lock",
    "Cargo.toml",
    "README.md",
    "crates/cli/Cargo.toml",
    "crates/cli/src/lib.rs",
    "crates/core/Cargo.toml",
    "crates/core/schema.json",
    "crates/core/src/lib.rs",
    "docs/guide.md",
    "src/lib.rs",
  ];
  const recordedRoot = 'pub const SCHEMA: &str = include_str!("../crates/core/schema.json");\n';

  test("a root package source that includes a file under core forces full when that file changes", async () => {
    const model = await affectedFor(ROOT_PACKAGE_METADATA, [{ path: "crates/core/schema.json", status: "M" }], {
      files,
      sources: { "src/lib.rs": recordedRoot },
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger(
        'src/lib.rs reads "../crates/core/schema.json", which is not a literal path inside crate app',
        "src/lib.rs",
      ),
    ]);
  });

  test.each(["src/lib.rs", "README.md", "docs/guide.md"])(
    "a change to %s, a root source, readme or ignored doc, selects the root package app and its dependent cli",
    async (path) => {
      const model = await affectedFor(ROOT_PACKAGE_METADATA, [{ path, status: "M" }], { files });

      expectNarrowedTo(model, ["rust:app", "rust:cli"]);
    },
  );

  test("a root package include that leaves the repository forces full; one naming a root path stays inside app", async () => {
    const lib = [
      'pub const A: &str = include_str!("../../outside.txt");',
      'pub const B: &[u8] = include_bytes!("/etc/hosts");',
      'pub const C: &str = include_str!("../README.md");',
      'pub const D: &str = include_str!("../..");',
      'pub const E: &str = include_str!("../crates/core");',
      "",
    ].join("\n");
    const model = await affectedFor(ROOT_PACKAGE_METADATA, [{ path: "README.md", status: "M" }], {
      files,
      sources: { "src/lib.rs": lib },
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger('src/lib.rs reads "../..", which is not a literal path inside crate app', "src/lib.rs"),
      rustTrigger('src/lib.rs reads "../../outside.txt", which is not a literal path inside crate app', "src/lib.rs"),
      rustTrigger('src/lib.rs reads "../crates/core", which is not a literal path inside crate app', "src/lib.rs"),
      rustTrigger('src/lib.rs reads "/etc/hosts", which is not a literal path inside crate app', "src/lib.rs"),
    ]);
  });
});

describe("rust provider: a package vendored into the repository (AC 3, AC 6)", () => {
  const vendoredFiles = [
    ".cargo/config.toml",
    "Cargo.lock",
    "Cargo.toml",
    "crates/core/Cargo.toml",
    "crates/core/src/lib.rs",
    "src/lib.rs",
    "vendor/unicode-ident/Cargo.toml",
    "vendor/unicode-ident/src/lib.rs",
    "vendor/unicode-ident/src/tables.rs",
  ];

  test("a change to the vendored unicode-ident forces full, naming it, instead of selecting only app", async () => {
    const model = await affectedFor(VENDORED_METADATA, [{ path: "vendor/unicode-ident/src/lib.rs", status: "M" }], {
      files: vendoredFiles,
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger(
        "vendor/unicode-ident/src/lib.rs belongs to crate unicode-ident, which is not a workspace member",
        "vendor/unicode-ident/src/lib.rs",
      ),
      {
        group: "unclaimed",
        file: "vendor/unicode-ident/src/lib.rs",
        reason: "unclaimed non-ignored input: vendor/unicode-ident/src/lib.rs",
      },
    ]);
  });

  test("a vendored source is not scanned for inputs: a published package reads nothing outside its own files", async () => {
    const model = await affectedFor(VENDORED_METADATA, [{ path: "src/lib.rs", status: "M" }], {
      files: vendoredFiles,
      sources: { "vendor/unicode-ident/src/lib.rs": 'include!(concat!(env!("OUT_DIR"), "/tables.rs"));\n' },
    });

    expectNarrowedTo(model, ["rust:app"]);
  });
});

describe("rust provider: a target whose source lies outside its package (AC 3, AC 6)", () => {
  test("cli's bin built from bin/cli.rs forces full selection, rather than letting the root package claim the file", async () => {
    const model = await affectedFor(OUTSIDE_TARGET_METADATA, [{ path: "bin/cli.rs", status: "M" }], {
      files: ["Cargo.lock", "Cargo.toml", "bin/cli.rs", "crates/cli/Cargo.toml", "crates/cli/src/lib.rs", "src/lib.rs"],
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger("crate cli builds its bin target cli from bin/cli.rs, outside its package directory", "bin/cli.rs"),
    ]);
  });

  test("in a virtual workspace with no root package, an unowned target source still forces full selection", async () => {
    const metadata = JSON.parse(OUTSIDE_TARGET_METADATA) as {
      packages: { id: string; name: string }[];
      workspace_members: string[];
      resolve: { nodes: { id: string }[] };
    };
    const rootId = metadata.packages.find((pkg) => pkg.name === "app")?.id;
    metadata.packages = metadata.packages.filter((pkg) => pkg.id !== rootId);
    metadata.workspace_members = metadata.workspace_members.filter((id) => id !== rootId);
    metadata.resolve.nodes = metadata.resolve.nodes.filter((node) => node.id !== rootId);

    const model = await affectedFor(JSON.stringify(metadata), [{ path: "crates/cli/src/lib.rs", status: "M" }], {
      files: ["Cargo.lock", "Cargo.toml", "bin/cli.rs", "crates/cli/Cargo.toml", "crates/cli/src/lib.rs"],
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger("crate cli builds its bin target cli from bin/cli.rs, outside its package directory", "bin/cli.rs"),
    ]);
  });

  test("a root-package target whose source climbs above the workspace root forces full selection", async () => {
    const metadata = JSON.parse(ROOT_PACKAGE_METADATA) as {
      packages: { name: string; targets: { kind: string[]; name: string; src_path: string }[] }[];
    };
    const app = metadata.packages.find((pkg) => pkg.name === "app");
    app?.targets.push({ kind: ["bin"], name: "tool", src_path: `${WORKSPACE_ROOT}/../outside.rs` });

    const model = await affectedFor(JSON.stringify(metadata), [{ path: "src/lib.rs", status: "M" }], {
      files: [
        "Cargo.lock",
        "Cargo.toml",
        "crates/cli/Cargo.toml",
        "crates/cli/src/lib.rs",
        "crates/core/Cargo.toml",
        "crates/core/src/lib.rs",
        "src/lib.rs",
      ],
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger(
        "crate app builds its bin target tool from ../outside.rs, outside its package directory",
        "../outside.rs",
      ),
    ]);
  });

  test("a local target inside its package whose source is not a .rs file forces full selection", async () => {
    const metadata = JSON.parse(CORE_API_CLI_METADATA) as {
      packages: { name: string; targets: { kind: string[]; name: string; src_path: string }[] }[];
    };
    const cli = metadata.packages.find((pkg) => pkg.name === "cli");
    if (cli?.targets[0]) cli.targets[0].src_path = `${WORKSPACE_ROOT}/crates/cli/src/main.inc`;

    const model = await affectedFor(JSON.stringify(metadata), [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: WORKSPACE_FILES.map((file) => (file === "crates/cli/src/main.rs" ? "crates/cli/src/main.inc" : file)),
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger(
        "crate cli builds its bin target cli from crates/cli/src/main.inc, which this scan does not read",
        "crates/cli/src/main.inc",
      ),
    ]);
  });

  test("a workspace member whose manifest lies outside the workspace root forces full and is excluded from in-repo crate ownership", async () => {
    const metadata = JSON.parse(CORE_API_CLI_METADATA) as {
      packages: {
        id: string;
        name: string;
        version: string;
        source: string | null;
        manifest_path: string;
        dependencies: unknown[];
        features: Record<string, string[]>;
        targets: { kind: string[]; name: string; src_path: string }[];
      }[];
      workspace_members: string[];
      resolve: {
        nodes: {
          id: string;
          dependencies: string[];
          deps: { name: string; pkg: string; dep_kinds: { kind: string | null; target: string | null }[] }[];
          features: string[];
        }[];
      };
    };
    const coreId = metadata.packages.find((pkg) => pkg.name === "core")?.id as string;
    const siblingId = `path+file://${WORKSPACE_ROOT}/../sibling#0.1.0`;
    metadata.packages.push({
      id: siblingId,
      name: "sibling",
      version: "0.1.0",
      source: null,
      manifest_path: `${WORKSPACE_ROOT}/../sibling/Cargo.toml`,
      dependencies: [],
      features: {},
      targets: [{ kind: ["lib"], name: "sibling", src_path: `${WORKSPACE_ROOT}/../sibling/src/lib.rs` }],
    });
    metadata.workspace_members.push(siblingId);
    metadata.resolve.nodes.push({
      id: siblingId,
      dependencies: [coreId],
      deps: [{ name: "core", pkg: coreId, dep_kinds: [{ kind: null, target: null }] }],
      features: [],
    });

    const model = await affectedFor(JSON.stringify(metadata), [{ path: "crates/core/src/lib.rs", status: "M" }]);

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger(
        "crate sibling builds its lib target sibling from ../sibling/src/lib.rs, outside its package directory",
        "../sibling/src/lib.rs",
      ),
    ]);
    expect(model.targets.map((target) => target.id)).toEqual(["rust:api", "rust:cli", "rust:core"]);
  });
});

describe("rust provider: a local package outside the workspace members (AC 3, AC 6)", () => {
  const excludedFiles = [
    "Cargo.lock",
    "Cargo.toml",
    "crates/api/Cargo.toml",
    "crates/api/src/lib.rs",
    "crates/core/Cargo.toml",
    "crates/core/src/lib.rs",
    "src/lib.rs",
    "vendor/shim/Cargo.toml",
    "vendor/shim/src/lib.rs",
  ];

  test("a change to an excluded package inside the root package forces full, naming it, instead of selecting only app", async () => {
    const model = await affectedFor(EXCLUDED_PATH_METADATA, [{ path: "vendor/shim/src/lib.rs", status: "M" }], {
      files: excludedFiles,
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger(
        "vendor/shim/src/lib.rs belongs to crate shim, which is not a workspace member",
        "vendor/shim/src/lib.rs",
      ),
      {
        group: "unclaimed",
        file: "vendor/shim/src/lib.rs",
        reason: "unclaimed non-ignored input: vendor/shim/src/lib.rs",
      },
    ]);
  });

  test("a member change reaches its member dependents through an excluded package, which gets no per-crate run", async () => {
    const model = await affectedFor(EXCLUDED_PATH_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: excludedFiles,
    });

    expectNarrowedTo(model, ["rust:api", "rust:core"]);
  });

  test("an excluded package's own dev-dependencies do not trigger the per-crate feature check on a member change", async () => {
    const metadata = JSON.parse(EXCLUDED_PATH_METADATA) as {
      packages: {
        name: string;
        dependencies: {
          name: string;
          rename: string | null;
          kind: string | null;
          optional: boolean;
          uses_default_features: boolean;
          features: string[];
          target: string | null;
        }[];
      }[];
    };
    const shim = metadata.packages.find((pkg) => pkg.name === "shim");
    shim?.dependencies.push({
      name: "core",
      rename: null,
      kind: "dev",
      optional: false,
      uses_default_features: true,
      features: [],
      target: "cfg(unix)",
    });

    const model = await affectedFor(JSON.stringify(metadata), [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: excludedFiles,
    });

    expectNarrowedTo(model, ["rust:api", "rust:core"]);
  });

  test("an excluded local path dependency with an out-of-crate include forces full on a member change", async () => {
    const model = await affectedFor(EXCLUDED_PATH_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: [...excludedFiles, "README.md"],
      sources: { "vendor/shim/src/lib.rs": 'pub const X: &str = include_str!("../../README.md");\n' },
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger(
        'vendor/shim/src/lib.rs reads "../../README.md", which is not a literal path inside crate shim',
        "vendor/shim/src/lib.rs",
      ),
    ]);
  });

  test("an excluded package's build script or proc macro forces full selection, as a member's does", async () => {
    const model = await affectedFor(EXCLUDED_OPAQUE_METADATA, [{ path: "crates/app/src/lib.rs", status: "M" }], {
      files: [
        "Cargo.lock",
        "Cargo.toml",
        "crates/app/Cargo.toml",
        "crates/app/src/lib.rs",
        "vendor/gen/Cargo.toml",
        "vendor/gen/build.rs",
        "vendor/gen/src/lib.rs",
        "vendor/mac/Cargo.toml",
        "vendor/mac/src/lib.rs",
      ],
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger(
        "the per-crate run of app@0.1.0 reaches the proc macro mac@0.1.0, whose host build this check cannot evaluate",
      ),
      rustTrigger(
        "local package gen has a build script, whose inputs cargo metadata does not show",
        "vendor/gen/build.rs",
      ),
      rustTrigger(
        "local package mac is a proc macro, whose expansion may read inputs cargo metadata does not show",
        "vendor/mac/src/lib.rs",
      ),
    ]);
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

      const reason = `build or compiler config changed: ${config}`;
      expect(model.mode).toBe("full");
      expect(model.forceFull).toEqual({
        group: "root-build",
        file: config,
        reason,
        triggers: [{ group: "root-build", file: config, reason }],
      });
      expect(model.typecheckFallback).toEqual({ reason, command: CARGO_GATES.typecheck });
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

  const unreproducible = "which a per-crate cargo check cannot reproduce";
  test.each([
    [["cargo", "clippy", "--workspace", "--all-targets"], `runs cargo clippy, ${unreproducible}`],
    [["pnpm", "exec", "tsrs", "--noEmit"], `runs pnpm, not cargo, ${unreproducible}`],
    [["cargo", "check", "--workspace", "--all-targets", "--all-features"], `passes --all-features, ${unreproducible}`],
    [
      ["cargo", "check"],
      `builds the root package or the default members (no --workspace), ${unreproducible}; the configured full typecheck command builds no dev-dependency targets (no --all-targets), ${unreproducible}`,
    ],
  ])(
    "a typecheck gate that is not plain cargo check, %j, leaves the typecheck graph unverified and test selection narrowed",
    async (gate, what) => {
      const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/cli/src/main.rs", status: "M" }], {
        gates: { typecheck: gate },
      });

      expect(model.mode).toBe("affected");
      expect(model.forceFull).toBeNull();
      expect(model.targets.map((target) => target.commands.test)).toEqual([["cargo", "test", "-p", "cli@0.1.0"]]);
      expect(model.typecheckFallback).toEqual({
        reason: `the configured full typecheck command ${what}`,
        command: gate,
      });
    },
  );

  test("a typecheck gate of two argvs cannot be stood in for per crate: no per-crate check argv and the full typecheck runs", async () => {
    const gate = [
      ["cargo", "check", "--workspace", "--all-targets"],
      ["cargo", "check", "--workspace"],
    ];
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/cli/src/main.rs", status: "M" }], {
      gates: { typecheck: gate },
    });

    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(model.targets.map((target) => target.commands)).toEqual([{ test: ["cargo", "test", "-p", "cli@0.1.0"] }]);
    expect(model.typecheckFallback).toEqual({
      reason: "the configured full typecheck runs 2 commands, which a per-crate cargo check cannot reproduce",
      command: gate,
    });
  });

  test("the provider emits no per-crate check argv for a check gate it cannot stand in for", async () => {
    const outputs: ProviderOutput[] = [];
    const rust = resolveProviders(affectedTestConfig()).find((provider) => provider.id === "rust") as AffectedProvider;
    const recording: AffectedProvider = {
      id: "rust",
      detect: (repo) => rust.detect(repo),
      async affected(input) {
        const output = await rust.affected(input);
        outputs.push(output);
        return output;
      },
    };
    await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/cli/src/main.rs", status: "M" }], {
      gates: { typecheck: ["cargo", "clippy", "--workspace", "--all-targets"] },
      providers: [recording],
    });

    expect(outputs.map((output) => output.targets.map((target) => target.commands))).toEqual([
      [{ test: ["cargo", "test", "-p", "cli@0.1.0"] }],
    ]);
  });

  test.each([
    [["/opt/homebrew/bin/cargo", "test", "--workspace"], "runs /opt/homebrew/bin/cargo, not cargo", []],
    [["env", "RUSTFLAGS=-Dwarnings", "cargo", "test", "--workspace"], "runs env, not cargo", []],
    [["just", "test"], "runs just, not cargo", []],
    [["cargo", "nextest", "run", "--workspace"], "runs cargo nextest", []],
    [["cargo", "test", "--workspace", "--all-features"], "passes --all-features", ["--all-features"]],
    [["cargo", "test"], "builds the root package or the default members (no --workspace)", []],
  ])(
    "a full test gate that is not a plain cargo test --workspace, %j, forces full selection; the receipt lists the per-crate argv",
    async (gate, what, carried) => {
      const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/cli/src/main.rs", status: "M" }], {
        gates: { test: gate },
      });

      expect(model.mode).toBe("full");
      expect(model.forceFull?.triggers).toEqual([
        rustTrigger(`the configured full test command ${what}, which a per-crate cargo test cannot reproduce`),
      ]);
      expect(model.targets.map((target) => target.commands.test)).toEqual([
        ["cargo", "test", "-p", "cli@0.1.0", ...carried],
      ]);
    },
  );

  test("a change no member claims leaves the typecheck reason to the provider that owns it, though the check gate is not plain cargo", async () => {
    const web: AffectedProvider = {
      id: "web",
      async detect() {
        return true;
      },
      async affected(input) {
        const files = input.changed.map((entry) => entry.path);
        return {
          targets: [{ id: "app", files, commands: { test: ["web", "test"] }, reasons: ["owned by web"] }],
          claimed: files,
          precision: "package",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "web maps tests only" },
        };
      },
    };
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "web/app.ts", status: "M" }], {
      files: [...WORKSPACE_FILES, "web/app.ts"],
      gates: { typecheck: ["pnpm", "exec", "tsrs", "--noEmit"] },
      providers: [web],
    });

    expect(model.mode).toBe("affected");
    expect(model.typecheckFallback).toEqual({
      reason: "web maps tests only",
      command: ["pnpm", "exec", "tsrs", "--noEmit"],
    });
    expect(model.providers.map((provider) => provider.id)).toContain("rust");
  });

  test("a change no member claims runs no per-crate command, so a gate that is not plain cargo leaves it affected", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "docs/guide.md", status: "M" }], {
      files: [...WORKSPACE_FILES, "docs/guide.md"],
      gates: { test: ["just", "test"] },
    });

    expect(model.mode).toBe("affected");
    expect(model.forceFull).toBeNull();
    expect(model.targets).toEqual([]);
    expect(model.providers).toEqual([
      { id: "rust", version: CARGO_VERSION_TEXT, precision: "package", confidence: "exact", status: "ok" },
    ]);
  });

  test("a check gate building no test targets is not what cargo metadata's dev-unified features describe: the full typecheck runs", async () => {
    const model = await affectedFor(DEV_CHECK_METADATA, [{ path: "crates/x/src/lib.rs", status: "M" }], {
      files: memberFiles(["x", "p"]),
      gates: { typecheck: ["cargo", "check", "--workspace"] },
    });

    expect(model.mode).toBe("affected");
    expect(model.targets.map((target) => target.commands.test)).toEqual([["cargo", "test", "-p", "x@0.1.0"]]);
    expect(model.typecheckFallback).toEqual({
      reason:
        "the configured full typecheck command builds no dev-dependency targets (no --all-targets), which a per-crate cargo check cannot reproduce",
      command: ["cargo", "check", "--workspace"],
    });
  });
});

describe("rust provider: missing graph evidence forces all required targets (AC 6)", () => {
  test("a failing cargo --version probe is a provider error carrying cargo's message: a pinned toolchain rustup lacks", async () => {
    const { root, env } = fakeCargoWorkspace(CORE_API_CLI_METADATA, CARGO_VERSION_MISSING_TOOLCHAIN);
    const model = await evaluateChangeModel({
      root,
      config: affectedTestConfig(),
      diff: workspaceDiff([{ path: "crates/core/src/lib.rs", status: "M" }]),
      host: nodeHost(),
      env,
    });

    expectProviderError(
      model,
      "command failed (1): cargo --version\n" +
        `error: custom toolchain 'superman-missing-toolchain' specified in override file '${root}/rust-toolchain.toml' is not installed`,
    );
  });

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
        version: `superman ${RELEASE_VERSION}`,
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

function memberFiles(names: readonly string[]): string[] {
  return [
    "Cargo.lock",
    "Cargo.toml",
    ...names.flatMap((name) => [`crates/${name}/Cargo.toml`, `crates/${name}/src/lib.rs`]),
  ];
}

function featuresDiffer(root: string, pkg: string, narrowed: string, workspace: string) {
  return rustTrigger(
    `the per-crate run of ${root} builds ${pkg} with features [${narrowed}], the workspace build with [${workspace}]`,
  );
}

describe("rust provider: a crate narrows only on the workspace build's features (AC 4, AC 6)", () => {
  const files = memberFiles(["core", "api", "cli", "lite", "web"]);

  test("a core change: core alone lacks api's extra, lite turns core's defaults off, api, cli and web match", async () => {
    const model = await affectedFor(MEMBER_FEATURES_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files,
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      featuresDiffer("core@0.1.0", "core@0.1.0", "default, std", "default, extra, std"),
      featuresDiffer("lite@0.1.0", "core@0.1.0", "", "default, extra, std"),
    ]);
    expect(model.typecheckFallback?.command).toEqual(CARGO_GATES.typecheck);
    expect(model.targets.map((target) => target.id)).toEqual([
      "rust:api",
      "rust:cli",
      "rust:core",
      "rust:lite",
      "rust:web",
    ]);
  });

  test("a cli change narrows: through api and its own edge cli builds core exactly as the workspace does", async () => {
    const model = await affectedFor(MEMBER_FEATURES_METADATA, [{ path: "crates/cli/src/lib.rs", status: "M" }], {
      files,
    });

    expectNarrowedTo(model, ["rust:cli"]);
  });

  test("head-only evidence suffices: a PR changes feature requests only through a manifest or the lockfile, which force full", async () => {
    const model = await affectedFor(
      MEMBER_FEATURES_METADATA,
      [
        { path: "Cargo.lock", status: "M" },
        { path: "crates/web/Cargo.toml", status: "M" },
        { path: "crates/web/src/lib.rs", status: "M" },
      ],
      { files },
    );

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers.map((trigger) => [trigger.group, trigger.file])).toEqual([
      ["lock-toolchain", "Cargo.lock"],
      ["root-build", "crates/web/Cargo.toml"],
    ]);
  });
});

describe("rust provider: dev, build and conditional edges in the feature check (AC 6)", () => {
  const files = memberFiles(["core", "check", "helper", "app", "tool", "bridge", "plat", "opt"]);

  test("a crate's own dev-dependency requests count for its run: a check change narrows", async () => {
    const model = await affectedFor(DEV_FEATURES_METADATA, [{ path: "crates/check/src/lib.rs", status: "M" }], {
      files,
    });

    expect(model.mode).toBe("affected");
    expect(model.targets.map((target) => target.id)).toEqual(["rust:check"]);
  });

  test("another member's dev edge, a host-and-target package, a target-specific or an optional dependency force full", async () => {
    const model = await affectedFor(
      DEV_FEATURES_METADATA,
      ["app", "tool", "plat", "opt"].map((name) => ({ path: `crates/${name}/src/lib.rs`, status: "M" as const })),
      { files },
    );

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      featuresDiffer("app@0.1.0", "core@0.1.0", "", "testing"),
      rustTrigger(
        "the per-crate run of helper@0.1.0 reaches plat@0.1.0, whose optional or target-specific dependencies this check cannot evaluate",
      ),
      rustTrigger(
        "the per-crate run of opt@0.1.0 reaches opt@0.1.0, whose optional or target-specific dependencies this check cannot evaluate",
      ),
      featuresDiffer("plat@0.1.0", "core@0.1.0", "", "testing"),
      rustTrigger(
        "the per-crate run of plat@0.1.0 reaches plat@0.1.0, whose optional or target-specific dependencies this check cannot evaluate",
      ),
      rustTrigger(
        "the per-crate run of tool@0.1.0 builds core@0.1.0 for both the host and the target, which this check cannot evaluate",
      ),
    ]);
  });
});

describe("rust provider: a feature request applies only through the edge that declares it (AC 6)", () => {
  test("a non-root member's dev-only z/bar enables nothing in x's run: cargo builds z without bar, so x forces full", async () => {
    const model = await affectedFor(DEV_TABLE_REQUEST_METADATA, [{ path: "crates/x/src/lib.rs", status: "M" }], {
      files: memberFiles(["x", "y", "z"]),
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([featuresDiffer("x@0.1.0", "z@0.1.0", "", "bar")]);
  });

  test("a build dependency's request reaches only its own package, not a normal dependency under the same extern name", async () => {
    const model = await affectedFor(SAME_EXTERN_METADATA, [{ path: "crates/w/src/lib.rs", status: "M" }], {
      files: memberFiles(["w", "v", "z", "zb"]),
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([featuresDiffer("w@0.1.0", "z@0.1.0", "", "bar")]);
  });

  test.each([
    ["x", 'its dependency declaration p = { features = ["f"] }'],
    ["y", "its feature table entry p/f"],
  ])("%s requests f through %s, which reaches p and never q, though q declares f too: narrowed", async (member) => {
    const model = await affectedFor(NAMED_REQUEST_METADATA, [{ path: `crates/${member}/src/lib.rs`, status: "M" }], {
      files: memberFiles(["x", "y", "p", "q"]),
    });

    expectNarrowedTo(model, [`rust:${member}`]);
  });
});

describe("rust provider: crates.io packages in the feature check (AC 6)", () => {
  const files = memberFiles(["gen", "span"]);

  test("span requests what the workspace enables on proc-macro2, so a span change narrows", async () => {
    const model = await affectedFor(REGISTRY_FEATURES_METADATA, [{ path: "crates/span/src/lib.rs", status: "M" }], {
      files,
    });

    expect(model.mode).toBe("affected");
    expect(model.targets.map((target) => target.id)).toEqual(["rust:span"]);
  });

  test("gen reaches proc-macro2 only through quote's proc-macro feature, so a gen change forces full", async () => {
    const model = await affectedFor(REGISTRY_FEATURES_METADATA, [{ path: "crates/gen/src/lib.rs", status: "M" }], {
      files,
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      featuresDiffer("gen@0.1.0", "proc-macro2@1.0.107", "proc-macro", "default, proc-macro, span-locations"),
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
    expect(model.typecheckFallback).toEqual({ reason, command: CARGO_GATES.typecheck });
    expect(model.targets.map((target) => target.id)).toEqual(["rust:cli", "rust:core"]);
  });

  test("a change no member claims still forces full: the build script may read an ignored docs file", async () => {
    const model = await affectedFor(BUILD_SCRIPT_METADATA, [{ path: "docs/api.yaml", status: "M" }], {
      files: ["Cargo.lock", "Cargo.toml", "crates/cli/Cargo.toml", "crates/cli/build.rs", "docs/api.yaml"],
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      {
        group: "unknown-ownership",
        file: "crates/cli/build.rs",
        provider: "rust",
        reason: "workspace member cli has a build script, whose inputs cargo metadata does not show",
      },
    ]);
  });

  test("a path dependency with a build script forces full selection, a registry dependency with one does not", async () => {
    const files = WORKSPACE_FILES.filter((file) => file !== "crates/codegen/Cargo.toml");
    const pathDependency = withDependencyBuildScript(CORE_API_CLI_METADATA, "codegen", null);
    const pathModel = await affectedFor(pathDependency, [{ path: "crates/core/src/lib.rs", status: "M" }], { files });

    expect(pathModel.mode).toBe("full");
    expect(pathModel.forceFull?.triggers).toContainEqual({
      group: "unknown-ownership",
      provider: "rust",
      file: "crates/codegen/build.rs",
      reason: "local package codegen has a build script, whose inputs cargo metadata does not show",
    });

    const registryDependency = withDependencyBuildScript(
      CORE_API_CLI_METADATA,
      "codegen",
      "registry+https://github.com/rust-lang/crates.io-index",
    );
    const registryModel = await affectedFor(registryDependency, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files,
    });

    expect(registryModel.mode).toBe("affected");
    expect(registryModel.forceFull).toBeNull();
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

  test("a change no member claims still forces full: a macro's expansion may read an ignored docs file", async () => {
    const model = await affectedFor(PROC_MACRO_METADATA, [{ path: "docs/guide.md", status: "M" }], {
      files: [...procMacroFiles, "docs/guide.md"],
    });

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([offList("async-trait@0.1.89"), memberMacro]);
  });

  test("an allow-listed macro in a crate's closure still stops the feature check: cargo builds a proc macro's dependencies for the host", async () => {
    const model = await affectedFor(PROC_MACRO_METADATA, [{ path: "crates/errs/src/lib.rs", status: "M" }], {
      files: procMacroFiles,
    });

    const run = "the per-crate run of errs@0.1.0";
    expect(model.forceFull?.triggers).toEqual([
      offList("async-trait@0.1.89"),
      rustTrigger(
        `${run} builds syn@2.0.118 with features [clone-impls, default, derive, parsing, printing, proc-macro], the workspace build with [clone-impls, default, derive, full, parsing, printing, proc-macro, visit-mut]`,
      ),
      rustTrigger(
        `${run} reaches syn@2.0.118, whose optional or target-specific dependencies this check cannot evaluate`,
      ),
      rustTrigger(`${run} reaches the proc macro thiserror-impl@2.0.18, whose host build this check cannot evaluate`),
      memberMacro,
    ]);
  });

  test("derived negative case: the listed names from a registry other than crates.io force full", async () => {
    const recorded = fromOtherRegistry(PROC_MACRO_METADATA, ["serde_derive", "thiserror-impl"]);
    const model = await affectedFor(recorded, otherChange, { files: procMacroFiles });

    expect(model.forceFull?.triggers).toEqual([
      offList("async-trait@0.1.89"),
      offList("serde_derive@1.0.229"),
      offList("thiserror-impl@2.0.18"),
      memberMacro,
    ]);
  });
});

describe("rust provider: hidden source inputs force full selection (AC 6)", () => {
  const coreReads = (arg: string) =>
    rustTrigger(
      `crates/core/src/lib.rs reads ${arg}, which is not a literal path inside crate core`,
      "crates/core/src/lib.rs",
    );
  const coreWith = (lib: string) =>
    affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      sources: { "crates/core/src/lib.rs": lib },
    });

  test("Round-7 per-offset attr cache, raw-string segment tree, visited automaton, nested attrs, and precomputed crate scopes stay linear", async () => {
    const config = affectedTestConfig();
    const { host: nestedHost } = responderHost([
      [(call) => call.args[0] === "--version", { stdout: `${CARGO_VERSION_TEXT}\n` }],
      [() => true, { stdout: CORE_API_CLI_METADATA }],
    ]);
    const nestedModel = await evaluateChangeModel({
      root: WORKSPACE_ROOT,
      config: { ...config, gates: { ...config.gates, ...CARGO_GATES } },
      diff: workspaceDiff([{ path: "crates/core/src/lib.rs", status: "M" }], {
        files: [
          ...WORKSPACE_FILES,
          "crates/core/src/nested_probe.rs",
          "crates/core/src/use_probe.rs",
          "crates/core/src/raw_probe.rs",
        ],
        sources: {
          "crates/core/src/lib.rs":
            '#[path = "inner.rs"]\nmod inner;\n/// use core::{fmt}; *include\n/// let s = r#"foo"#;\n/// use core::{ #[cfg_attr(any(), doc = r#"unclosed)] include as load };\npub fn ok() {}\n',
          "crates/core/src/nested_probe.rs": '#[doc = "x", #[path = "../../../outside.rs"] mod stolen; ]',
          "crates/core/src/use_probe.rs":
            '/// r#"ok"#\n/// use core::{ #[cfg_attr(any(), doc = r##"a "# ] b"##)] include as load };',
          "crates/core/src/raw_probe.rs": '/// foo#"a"#)',
        },
      }),
      host: nestedHost,
      env: {},
    });
    expect(nestedModel.mode).toBe("full");
    expect(nestedModel.forceFull?.triggers).toEqual([
      rustTrigger(
        'crates/core/src/nested_probe.rs reads "../../../outside.rs", which is not a literal path inside crate core',
        "crates/core/src/nested_probe.rs",
      ),
      rustTrigger(
        "crates/core/src/raw_probe.rs builds an attribute from a macro metavariable that this scan cannot read",
        "crates/core/src/raw_probe.rs",
      ),
      rustTrigger(
        "crates/core/src/use_probe.rs builds an attribute from a macro metavariable that this scan cannot read",
        "crates/core/src/use_probe.rs",
      ),
      rustTrigger(
        "crates/core/src/use_probe.rs imports include with a use declaration, which can rename it beyond this textual scan",
        "crates/core/src/use_probe.rs",
      ),
    ]);

    const files = [
      ...WORKSPACE_FILES,
      "crates/core/src/adv_r7_blk_rejoin.rs",
      "crates/core/src/adv_r7_line_rejoin.rs",
      "crates/core/src/adv_r7_raw_rejoin.rs",
      "crates/core/src/adv_r7_quote_rejoin.rs",
      "crates/core/src/adv_r7_quote_suffix.rs",
      "crates/core/src/adv_r7_use_visited.rs",
      "crates/core/src/adv_r7_distinct_raw.rs",
      "crates/core/src/adv_r7_nested_doc.rs",
    ];
    const rejoinInner = rustWorkloadSize(380, 80);
    const rejoinTail = rustWorkloadSize(1400, 200);
    const rejoinDup = rustWorkloadSize(3, 2);
    const useVisitedRepeats = rustWorkloadSize(750, 150);
    const useVisitedDup = rustWorkloadSize(8, 2);
    const distinctRawCount = rustWorkloadSize(240, 40);
    const distinctRawQuotes = rustWorkloadSize(14000, 500);
    const nestedDocDepth = rustWorkloadSize(1000, 200);
    const dupDoc = (doc: string, times: number) =>
      Array.from({ length: times }, (_, idx) => `${doc}\npub fn f${idx}() {}`).join("\n");
    const distinctRaw = `${Array.from(
      { length: distinctRawCount },
      (_, i) => `use #[r${"#".repeat(i + 1)}" a "${"#".repeat(i + 1)}]`,
    ).join(" ")}${' "'.repeat(distinctRawQuotes)}`;
    const { host } = responderHost([
      [(call) => call.args[0] === "--version", { stdout: `${CARGO_VERSION_TEXT}\n` }],
      [() => true, { stdout: CORE_API_CLI_METADATA }],
    ]);
    const diff = workspaceDiff([{ path: "crates/core/src/lib.rs", status: "M" }], {
      files,
      sources: {
        "crates/core/src/adv_r7_blk_rejoin.rs": dupDoc(
          `/// ${"use #[/* ".repeat(rejoinInner)}${" */".repeat(rejoinInner)} ${"a ".repeat(rejoinTail)}]`,
          rejoinDup,
        ),
        "crates/core/src/adv_r7_line_rejoin.rs": dupDoc(
          `/// ${"use #[// ".repeat(rejoinInner)}\n/// ${"a ".repeat(rejoinTail)}]`,
          rejoinDup,
        ),
        "crates/core/src/adv_r7_raw_rejoin.rs": dupDoc(
          `/// ${'use #[r#" '.repeat(rejoinInner)}"# ${"a ".repeat(rejoinTail)}]`,
          rejoinDup,
        ),
        "crates/core/src/adv_r7_quote_rejoin.rs": dupDoc(
          `/// use #[" ${'use #[\\" '.repeat(rejoinInner)}" ${"a ".repeat(rejoinTail)}]`,
          rejoinDup,
        ),
        "crates/core/src/adv_r7_quote_suffix.rs": dupDoc(
          `/// use #[" ${'use #[\\" '.repeat(rejoinInner)}"${"r".repeat(rejoinTail)}]`,
          rejoinDup,
        ),
        "crates/core/src/adv_r7_use_visited.rs": dupDoc(`/// ${"use ::".repeat(useVisitedRepeats)}`, useVisitedDup),
        "crates/core/src/adv_r7_distinct_raw.rs": `/// ${distinctRaw}`,
        "crates/core/src/adv_r7_nested_doc.rs": `${"#[cfg_attr(".repeat(nestedDocDepth)}${"]".repeat(nestedDocDepth)}`,
      },
    });
    const started = process.cpuUsage();
    const model = await evaluateChangeModel({
      root: WORKSPACE_ROOT,
      config: { ...config, gates: { ...config.gates, ...CARGO_GATES } },
      diff,
      host,
      env: {},
    });
    const elapsedMs = cpuElapsedMs(started);

    expect(elapsedMs).toBeLessThan(rustTimingBudgetMs(2200));
    expectCoreClosure(model);

    const crateCount = rustWorkloadSize(200, 40);
    const pathRepeats = rustWorkloadSize(4000, 500);
    const lastCrate = `c${crateCount - 1}`;
    const chainPkgs = Array.from({ length: crateCount }, (_, i) => {
      const name = `c${i}`;
      const dir = `crates/${name}`;
      return {
        name,
        version: "0.1.0",
        id: `path+file://${WORKSPACE_ROOT}/${dir}#0.1.0`,
        source: null,
        dependencies: [],
        targets: [
          {
            kind: ["lib"],
            crate_types: ["lib"],
            name,
            src_path: `${WORKSPACE_ROOT}/${dir}/src/lib.rs`,
            edition: "2021",
          },
        ],
        features: {},
        manifest_path: `${WORKSPACE_ROOT}/${dir}/Cargo.toml`,
        edition: "2021",
      };
    });
    const chainNodes = chainPkgs.map((pkg, i) => ({
      id: pkg.id,
      dependencies: i > 0 ? [chainPkgs[i - 1].id] : [],
      deps: i > 0 ? [{ name: chainPkgs[i - 1].name, pkg: chainPkgs[i - 1].id, dep_kinds: [{ kind: null }] }] : [],
      features: [],
    }));
    const chainMeta = JSON.stringify({
      packages: chainPkgs,
      workspace_members: chainPkgs.map((pkg) => pkg.id),
      resolve: { nodes: chainNodes },
      version: 1,
      workspace_root: WORKSPACE_ROOT,
    });
    const chainFiles = [
      "Cargo.toml",
      "Cargo.lock",
      ...chainPkgs.flatMap((pkg) => [`crates/${pkg.name}/Cargo.toml`, `crates/${pkg.name}/src/lib.rs`]),
    ];
    const chainHost = responderHost([
      [(call) => call.args[0] === "--version", { stdout: `${CARGO_VERSION_TEXT}\n` }],
      [() => true, { stdout: chainMeta }],
    ]).host;
    const chainDiff = workspaceDiff([{ path: `crates/${lastCrate}/src/lib.rs`, status: "M" }], {
      files: chainFiles,
      sources: {
        "crates/c0/src/lib.rs": `#[macro_export]\nmacro_rules! m { () => {}; }\n${'#[path = "inner.rs"]\nmod m;\n'.repeat(pathRepeats)}`,
      },
    });
    const chainStarted = process.cpuUsage();
    const chainModel = await evaluateChangeModel({
      root: WORKSPACE_ROOT,
      config: { ...config, gates: { ...config.gates, ...CARGO_GATES } },
      diff: chainDiff,
      host: chainHost,
      env: {},
    });
    const chainElapsedMs = cpuElapsedMs(chainStarted);

    expect(chainElapsedMs).toBeLessThan(rustTimingBudgetMs(3000));
    expectNarrowedTo(chainModel, [`rust:${lastCrate}`]);
  });

  test("an unclosed raw string at offset zero still narrows cleanly", async () => {
    expectCoreClosure(await coreWith('r#"unclosed " include_str!("../../../outside.txt");'));
  });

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

  test("a docs-only change that a member includes as its crate docs forces full, though no member claims it and docs/** is ignored", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "docs/guide.md", status: "M" }], {
      files: [...WORKSPACE_FILES, "docs/guide.md"],
      sources: { "crates/core/src/lib.rs": '#![doc = include_str!("../../../docs/guide.md")]\n' },
    });

    const reason =
      'crates/core/src/lib.rs reads "../../../docs/guide.md", which is not a literal path inside crate core';
    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      { group: "unknown-ownership", file: "crates/core/src/lib.rs", provider: "rust", reason },
    ]);
  });

  test("a source no member owns is built by no per-crate run: the root examples/demo.rs including a core file is not scanned", async () => {
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/cli/src/main.rs", status: "M" }], {
      sources: { "examples/demo.rs": 'const SCHEMA: &str = include_str!("../crates/core/schema.json");\n' },
    });

    expectNarrowedTo(model, ["rust:cli"]);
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
    const model = await coreWith(lib);

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      coreReads('"../../../e.txt"'),
      coreReads('"../../../f.txt"'),
      coreReads('"../../../g.rs"'),
      coreReads('"../../../h.rs"'),
      coreReads('"../../../i.rs"'),
    ]);
  });

  test("a space before or after an include's `!` still makes it an input", async () => {
    const lib = [
      'pub const S: &str = include_str !("../../../s.txt");',
      "pub const T: &[u8] = include_bytes",
      '    ! ["../../../t.bin"];',
      'include !("../../../u.rs");',
      "",
    ].join("\n");

    const model = await coreWith(lib);

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      coreReads('"../../../s.txt"'),
      coreReads('"../../../t.bin"'),
      coreReads('"../../../u.rs"'),
    ]);
  });

  test("a use that imports or renames an include macro forces full; prose that only says use does not", async () => {
    const prose = [
      "#![allow(unused)]",
      "const ARR: [u8; 1] = [0];",
      "use /* a;b */ std::io;",
      "use std::io; // a;b",
      ...Array.from({ length: 50 }, (_, index) => `/// line ${index} we use here`),
      "/// Text we use at runtime.",
      "/// We include this helper.",
      "/// foo_include_str",
      "/// include_str_extra",
      '// include_str!("../../../outside.txt")',
      '//// include_str!("../../../outside.txt")',
      '/* include_str!("../../../outside.txt") */',
      '/*** include_str!("../../../outside.txt") */',
      "/**/",
      '/** doc */ pub const DOC_AFTER_STR: &str = "include_str!(\\"../../../outside.txt\\")";',
      'pub const INCLUDE_STR_TEXT: &str = "include_str!(\\"../../../outside.txt\\")";',
      'pub const INCLUDE_STR_RAW: &str = r#"include_str!("../../../outside.txt")"#;',
      "pub fn include() {}",
      'pub const D: &str = include_str!("data.txt");',
      "/// Bytes we use in tests.",
      'pub const E: &[u8] = include_bytes !("data.bin");',
      "/// Code we use here.",
      'include!("inner.rs");',
      'r#include!("inner.rs");',
      "/// Code we use in tests.",
      'include !("tests.rs");',
      'pub const RAW: &str = r#"path = "../../../ignored.rs""#;',
      'pub const USE_TEXT: &str = "use core::include;";',
      'pub const USE_RAW: &str = r#"use core::include;"#;',
      "pub const SEMI_CHAR: char = ';';",
      '#[doc = "path = ../../../ignored.rs"]',
      '/// See #[ (path = "../../../ignored.rs") ] for tuple syntax.',
      '#[other(path = "../../../ignored.rs")]',
      '#[allow_it(path = "../../../ignored.rs")]',
      '#[paths(path = "../../../ignored.rs")]',
      '#[path(path = "../../../ignored.rs")]',
      '#[cfg_attr = (path = "../../../ignored.rs")]',
      '#[cfg_attrs(path = "../../../ignored.rs")]',
      "pub fn sep_attr_prose() {}",
      '#[cfg_attr(unix, doc = "path = ../../../ignored.rs", path(ignored), path = "inner.rs")]',
      '#[cfg_attr(unix, doc = "a", path = "a,b.rs")]',
      '#[cfg_attr(unix, foo::<&\'a str>(), path = "inner.rs")]',
      "mod inner;",
      "pub const LIFETIME_TAIL: char = 'x';",
      "",
    ];
    expectNarrowedTo(await coreWith(prose.join("\n")), ["rust:api", "rust:cli", "rust:core"]);
    const detachedCode = await coreWith('macro_call!([path = "../../../ignored.rs"]);\n');
    expect(detachedCode.mode).toBe("full");
    expect(detachedCode.forceFull?.triggers).toEqual([
      rustTrigger(
        "crates/core/src/lib.rs builds an attribute from a macro metavariable that this scan cannot read",
        "crates/core/src/lib.rs",
      ),
    ]);
    expectNarrowedTo(await coreWith('macro_call!(# (path = "../../../ignored.rs"));\n'), [
      "rust:api",
      "rust:cli",
      "rust:core",
    ]);

    const model = await coreWith(
      [
        "use std::include_str as load;",
        "pub use core::{include, include_bytes as bytes};",
        'pub const A: &str = load!("data.txt");',
        ...prose,
      ].join("\n"),
    );

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger(
        "crates/core/src/lib.rs imports include with a use declaration, which can rename it beyond this textual scan",
        "crates/core/src/lib.rs",
      ),
      rustTrigger(
        "crates/core/src/lib.rs names include_bytes outside an include call this scan can read",
        "crates/core/src/lib.rs",
      ),
      rustTrigger(
        "crates/core/src/lib.rs names include_str outside an include call this scan can read",
        "crates/core/src/lib.rs",
      ),
    ]);
  });

  test.each([
    [
      'pub const A: &str = include_str! /* c */ ("../../../a.txt");',
      'reads "../../../a.txt", which is not a literal path inside crate core',
    ],
    [
      'pub const B: &str = include_str /* c */ !("../../../b.txt");',
      'reads "../../../b.txt", which is not a literal path inside crate core',
    ],
    ['include /* c */ !("../../../d.rs");', 'reads "../../../d.rs", which is not a literal path inside crate core'],
    [
      'pub const E: &str = include_str // c\n!("../../../e.txt");',
      'reads "../../../e.txt", which is not a literal path inside crate core',
    ],
    [
      'pub const F: &[u8] = include_bytes! // c\n["../../../f.bin"];',
      'reads "../../../f.bin", which is not a literal path inside crate core',
    ],
    ['include // c\n!("../../../g.rs");', 'reads "../../../g.rs", which is not a literal path inside crate core'],
    ["/// Reads like `include!`, at compile time.", "names include outside an include call this scan can read"],
    ['# [path = "../../../c.rs"]\nmod c;', 'reads "../../../c.rs", which is not a literal path inside crate core'],
    ['#[ path="../../../h.rs"]\nmod h;', 'reads "../../../h.rs", which is not a literal path inside crate core'],
    ["use::core::include_str as load;", "names include_str outside an include call this scan can read"],
    ["use{core::include_str as load};", "names include_str outside an include call this scan can read"],
    [
      "use::core::include as load;",
      "imports include with a use declaration, which can rename it beyond this textual scan",
    ],
    [
      "use{core::include as load};",
      "imports include with a use declaration, which can rename it beyond this textual scan",
    ],
    [
      '#[cfg_attr(unix, cfg_attr(target_os = "linux", path = "linux.rs"), cfg_attr(target_os = "macos", path = "../../../outside.rs"))]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(unix, doc = "a\\"]b]\\"c", path = "../../../str.rs")]\nmod s;',
      'reads "../../../str.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(unix, doc = r##"a "# x ] \n b"##, path = "../../../r2.rs")]\nmod r2;',
      'reads "../../../r2.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(unix, doc = r"a\\", doc = "]", path = "../../../r0.rs")]\nmod r0;',
      'reads "../../../r0.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(unix, doc = "a\\\n]b", path = "../../../nl.rs")]\nmod nl;',
      'reads "../../../nl.rs", which is not a literal path inside crate core',
    ],
    [
      "#[cfg_attr(unix, foo('\\'', ']'), path = \"../../../ch.rs\")]\nmod ch;",
      'reads "../../../ch.rs", which is not a literal path inside crate core',
    ],
    [`include_str\n${"//     \n".repeat(20)}`, "names include_str outside an include call this scan can read"],
    ['include_str!("data.txt"', "names include_str outside an include call this scan can read"],
    ['let _ = (include_str, ("data.txt"));', "names include_str outside an include call this scan can read"],
    ['/// (see `include!` "data.txt")', "names include outside an include call this scan can read"],
    [
      '#[cfg_attr(unix, /* ]\n c */ path = "../../../blk.rs")]\nmod b;',
      'reads "../../../blk.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(unix, // note ]\n path = "../../../ln.rs")]\nmod l;',
      'reads "../../../ln.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(unix, foo([1, 2]), path = "../../../arr.rs")]\nmod a;',
      'reads "../../../arr.rs", which is not a literal path inside crate core',
    ],
    ['#[cfg_attr(unix, path = "inner.rs"', "has an unclosed path attribute that this scan cannot read"],
    [
      '# /* c\n d */ [ /* c */ path /* c */ = /* c */ "../../../p1.rs"]\nmod p1;',
      'reads "../../../p1.rs", which is not a literal path inside crate core',
    ],
    [
      '#[path // comment\n = "../../../p2.rs"]\nmod p2;',
      'reads "../../../p2.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr /* c */ (unix, path = "../../../p3.rs")]\nmod p3;',
      'reads "../../../p3.rs", which is not a literal path inside crate core',
    ],
    [
      "use core::{ // note; needed\n include as load };",
      "imports include with a use declaration, which can rename it beyond this textual scan",
    ],
    [
      "use /* a;\nb */ core::include as load;",
      "imports include with a use declaration, which can rename it beyond this textual scan",
    ],
    [
      '# /* a /* b */ c */ [path = "../../../outside.rs"]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[ /* a /* b */ c */ path = "../../../outside.rs"]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[path /* a /* b */ c */ = "../../../outside.rs"]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr /* a /* b */ c */ (unix, path = "../../../outside.rs")]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(unix, /* a /* b */ ] */ path = "../../../outside.rs")]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      "use /* a /* b */ ; c */ core::include as load;",
      "imports include with a use declaration, which can rename it beyond this textual scan",
    ],
    ['#[cfg_attr(unix, /* a /* b */ path = "inner.rs")]', "has an unclosed path attribute that this scan cannot read"],
    ['include_str /* a /* b */ !("data.txt");', "names include_str outside an include call this scan can read"],
    [
      "#[cfg_attr(all(), cfg_attr(any(), foo('\\x27',']')), path = \"../../../outside.rs\")]\nmod m;",
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      "#[cfg_attr(all(), cfg_attr(any(), foo('\\u{27}',']')), path = \"../../../outside.rs\")]\nmod m;",
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(all(), cfg_attr(any(), foo(b\'\\x00\',\'"\')), doc = "]", path = "../../../outside.rs")]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      "#[cfg_attr(unix, foo::<&'a str>(), path = \"../../../life.rs\")]\nmod m;\nconst C: char = 'x';",
      'reads "../../../life.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(all(), cfg_attr(any(), bar"a\\"]"), path = "../../../outside.rs")]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(unix, doc = br#"a]b"#, doc = cr#"c]d"#, path = "../../../rawbc.rs")]\nmod m;',
      'reads "../../../rawbc.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(r, doc = "a\\\\", doc = "]", path = "../../../esc.rs")]\nmod m;',
      'reads "../../../esc.rs", which is not a literal path inside crate core',
    ],
    ['#[cfg_attr(unix, doc = "unclosed]', "has an unclosed path attribute that this scan cannot read"],
    ['#[cfg_attr(unix, doc = r#"unclosed]', "has an unclosed path attribute that this scan cannot read"],
    [
      'const X: &str = "# //"; #[path = "../../../outside.rs"] mod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[doc = "# //"] #[path = "../../../outside.rs"] mod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      'const A: &str = "#/*";\n#[path = "../../../outside.rs"]\nmod m;\nconst B: &str = "*/";',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      'const S: &str = "#[cfg_attr(unix, /*";\n#[path = "../../../outside.rs"]\nmod m;\nconst T: &str = "*/)]";',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '// # /*\n#[path = "../../../outside.rs"]\nmod m;\n// */',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '/// #[cfg_attr(unix, doc = "foo\n#[path = "../../../outside.rs"]\nmod m;\n/// bar")]',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '// include_str! /*\npub const S: &str = include_str!("../../../outside.txt");\n// */ ("data.txt")',
      'reads "../../../outside.txt", which is not a literal path inside crate core',
    ],
    [
      'const X = ("include_str! //", include_str!("../../../outside.txt"),\n("data.txt"));',
      'reads "../../../outside.txt", which is not a literal path inside crate core',
    ],
    [
      'const S = r#"include/*"#;\npub const SECRET = include_str!("../../../outside.txt");\nconst T = r#"*/!("inner.rs")"#;',
      'reads "../../../outside.txt", which is not a literal path inside crate core',
    ],
    [
      '// include_str! /*\nuse core::include_str as load;\n// */ ("data.txt")\nconst S = load!("../../../outside.txt");',
      "names include_str outside an include call this scan can read",
    ],
    [
      '#[cfg_attr(all(), cfg_attr(any(), foo(\'r"a\\"]")), path = "../../../outside.rs")]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(all(), cfg_attr(any(), foo(\'br"a\\"]")), path = "../../../outside.rs")]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(all(), cfg_attr(any(), foo(\'cr"a\\"]")), path = "../../../outside.rs")]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(all(), cfg_attr(any(), foo(\'r#r"a\\"]")), path = "../../../outside.rs")]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(all(), cfg_attr(any(), foo(r#r"a\\"]")), path = "../../../outside.rs")]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(all(), cfg_attr(any(), foo(αr"a\\"]")), path = "../../../outside.rs")]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      "use core::{ #[cfg_attr(any(), foo([u8; 4]))] include as load };",
      "imports include with a use declaration, which can rename it beyond this textual scan",
    ],
    [
      "use core::r#include as load;",
      "imports include with a use declaration, which can rename it beyond this textual scan",
    ],
    [
      '#[r#path = "../../../outside.rs"]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[r#cfg_attr(unix, path = "../../../outside.rs")]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(unix, r#path = "../../../outside.rs")]\nmod m;',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    ['#! [path = "../../../outside.rs"]', 'reads "../../../outside.rs", which is not a literal path inside crate core'],
    [
      '#! [cfg_attr(unix, path = "../../../outside.rs")]',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '//! let b = include_bytes!("../../../outside.bin");',
      "names include_bytes outside an include call this scan can read",
    ],
    [
      'const X: i32 = 1; /** include!("../../../outside.rs"); */',
      "names include outside an include call this scan can read",
    ],
    ['/*! include_str!("../../../outside.txt"); */', "names include_str outside an include call this scan can read"],
    ['/// include !("../../../outside.rs")', "names include outside an include call this scan can read"],
    ['/// include /* c */ !("../../../outside.rs")', "names include outside an include call this scan can read"],
    ['/// r#include_str!("../../../outside.txt")', "names include_str outside an include call this scan can read"],
    [
      'r#include_str!("../../../outside.txt");',
      'reads "../../../outside.txt", which is not a literal path inside crate core',
    ],
    [
      'r#include!("../../../outside.rs");',
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    ['let _ = (include_str! , "data.txt");', "names include_str outside an include call this scan can read"],
    ["#[path = ]", "reads , which is not a literal path inside crate core"],
    [
      "#[cfg_attr(unix, foo(''), path = \"../../../outside.rs\")]\nmod m;",
      'reads "../../../outside.rs", which is not a literal path inside crate core',
    ],
    [
      '#[cfg_attr(unix, path = foo(path = "../../../a.rs"))]\nmod m;',
      'reads foo(path = "../../../a.rs", which is not a literal path inside crate core',
    ],
  ])("%j is read conservatively: it forces full", async (lib, what) => {
    const model = await coreWith(lib);

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger(`crates/core/src/lib.rs ${what}`, "crates/core/src/lib.rs"),
    ]);
  });

  const expectCoreBatch = async (cases: readonly (readonly [string, string, readonly string[]])[]) => {
    const files = [...WORKSPACE_FILES, ...cases.map(([name]) => `crates/core/src/${name}.rs`)];
    const sources = Object.fromEntries(cases.map(([name, src]) => [`crates/core/src/${name}.rs`, src]));
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files,
      sources,
    });
    const expected = cases
      .flatMap(([name, , whats]) => {
        const file = `crates/core/src/${name}.rs`;
        return whats.map((what) => rustTrigger(`${file} ${what}`, file));
      })
      .sort((left, right) => (left.reason < right.reason ? -1 : left.reason > right.reason ? 1 : 0));
    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual(expected);
  };

  test("Rust literal suffixes on strings, raw strings, and chars cannot turn the next literal into a raw string or block comment", async () => {
    const outsidePath = 'reads "../../../outside.rs", which is not a literal path inside crate core';
    const outsideTxt = 'reads "../../../outside.txt", which is not a literal path inside crate core';
    const wrap = (expr: string) =>
      `#[cfg_attr(all(), cfg_attr(any(), foo(${expr})), path = "../../../outside.rs")]\nmod m;`;
    await expectCoreBatch([
      ["s01_str_r", wrap('"x"r"a\\"]"'), [outsidePath]],
      ["s02_str_underscore_r", wrap('"x"_r"a\\"]"'), [outsidePath]],
      ["s03_str_br", wrap('"x"br"a\\"]"'), [outsidePath]],
      ["s04_str_cr", wrap('"x"cr"a\\"]"'), [outsidePath]],
      ["s05_bstr_r", wrap('b"x"r"a\\"]"'), [outsidePath]],
      ["s06_cstr_r", wrap('c"x"r"a\\"]"'), [outsidePath]],
      ["s07_char_r", wrap('\'x\'r"a\\"]"'), [outsidePath]],
      ["s08_bchar_r", wrap('b\'x\'r"a\\"]"'), [outsidePath]],
      ["s09_char_hex_r", wrap('\'\\x27\'r"a\\"]"'), [outsidePath]],
      ["s10_char_uni_r", wrap('\'\\u{27}\'r"a\\"]"'), [outsidePath]],
      ["s11_char_under_r", wrap('\'x\'_r"a\\"]"'), [outsidePath]],
      ["s12_raw_hash_r", wrap('r#"x"#r"a\\"]"'), [outsidePath]],
      ["s13_raw_plain_r", wrap('r"x"r"a\\"]"'), [outsidePath]],
      ["s14_braw_r", wrap('br#"x"#r"a\\"]"'), [outsidePath]],
      ["s15_craw_r", wrap('cr#"x"#r"a\\"]"'), [outsidePath]],
      [
        "s16_comment_swallow",
        [
          "macro_rules! ignore { ($($t:tt)*) => {}; }",
          'ignore!("x"r"a\\"/*");',
          'pub const SECRET: &str = include_str!("../../../outside.txt");',
          "// */",
        ].join("\n"),
        [outsideTxt],
      ],
    ]);
  });

  test("#[doc = ...], #![doc = ...], #[r#doc = ...], and #[cfg_attr(..., doc = ...)] decode escapes, raw strings, and adjacent spans", async () => {
    const namesIncludeStr = "names include_str outside an include call this scan can read";
    const namesIncludeBytes = "names include_bytes outside an include call this scan can read";
    const namesInclude = "names include outside an include call this scan can read";
    await expectCoreBatch([
      ["d01_doc_str", '#[doc = "include_str!(\\"../../../outside.txt\\")"]', [namesIncludeStr]],
      ["d02_inner_raw", '#![doc = r#"include_bytes!("../../../outside.bin")"#]', [namesIncludeBytes]],
      ["d03_cfg_doc", '#[cfg_attr(all(), doc = "include!(\\"../../../outside.rs\\")")]', [namesInclude]],
      ["d04_raw_doc_name", '#[r#doc = "include_str!(\\"../../../outside.txt\\")"]', [namesIncludeStr]],
      ["d05_cfg_raw_doc", '#[cfg_attr(all(), r#doc = "include_str!(\\"../../../outside.txt\\")")]', [namesIncludeStr]],
      ["d06_hex_low", '#[doc = "\\x69nclude_str!(\\"../../../outside.txt\\")"]', [namesIncludeStr]],
      ["d07_hex_up", '#[doc = "i\\x6Eclude_str!(\\"../../../outside.txt\\")"]', [namesIncludeStr]],
      ["d08_uni", '#[doc = "\\u{69}nclude_str!(\\"../../../outside.txt\\")"]', [namesIncludeStr]],
      ["d09_uni_under", '#[doc = "\\u{00_69}nclude_str!(\\"../../../outside.txt\\")"]', [namesIncludeStr]],
      ["d10_cont_lf", '#[doc = "inc\\\n   lude_str!(\\"../../../outside.txt\\")"]', [namesIncludeStr]],
      ["d11_cont_crlf", '#[doc = "inc\\\r\n\tlude_str!(\\"../../../outside.txt\\")"]', [namesIncludeStr]],
      ["d12_esc_nl", '#[doc = "# //\\ninclude_str!(\\"../../../outside.txt\\")"]', [namesIncludeStr]],
      ["d13_esc_crlf", '#[doc = "/// c\\r\\ninclude_str!(\\"../../../outside.txt\\")"]', [namesIncludeStr]],
      ["d14_esc_tab", '#[doc = "include\\t!(\\"../../../outside.rs\\")"]', [namesInclude]],
      ["d15_uni_oob", '#[doc = "\\u{110000}include_str!(\\"../../../outside.txt\\")"]', [namesIncludeStr]],
      ["d16_esc_bs_q", '#[doc = "a\\\\\\"include_str!(\\"../../../outside.txt\\")"]', [namesIncludeStr]],
      ["d17_adj_doc", '#[doc = "include"]\n#[doc = "!(\\"../../../outside.rs\\")"]', [namesInclude]],
      ["d18_adj_three", '#[doc = "a"]\n#[doc = "include"]\n#[doc = "!(\\"../../../outside.rs\\")"]', [namesInclude]],
      ["d19_line_then_attr", '/// include\n#[doc = "!(\\"../../../outside.rs\\")"]', [namesInclude]],
      ["d20_attr_then_line", '#[doc = "include"]\n/// !("../../../outside.rs")', [namesInclude]],
      ["d21_cfg_two_docs", '#[cfg_attr(unix, doc = "include", doc = "!(\\"../../../outside.rs\\")")]', [namesInclude]],
    ]);
  });

  test("#[doc = include_str!(...)], computed #[doc = ...], and unclosed #[doc = ...] force full conservatively", async () => {
    const outsidePath = 'reads "../../../outside.rs", which is not a literal path inside crate core';
    const docIncludeMd = 'includes "../README.md" as doc, which this scan does not read';
    await expectCoreBatch([
      ["d22_doc_include_md", '#![doc = include_str!("../README.md")]', [docIncludeMd]],
      [
        "d23_doc_include_rs",
        '#![doc = include_str!("inner.rs")]',
        ['includes "inner.rs" as doc, which this scan does not read'],
      ],
      ["d24_cfg_doc_inc", '#[cfg_attr(all(), doc = include_str!("../README.md"))]', [docIncludeMd]],
      ["d25_raw_doc_inc", '#[doc = r#include_str!("../README.md")]', [docIncludeMd]],
      [
        "d26_concat",
        '#[doc = concat!("include", "_str!(\\"../../../outside.txt\\")")]',
        ['computes doc from concat!("include", "_str!(\\"../../../outside.txt\\")"), which this scan does not read'],
      ],
      [
        "d27_cfg_concat_path",
        '#[cfg_attr(unix, doc = concat!("a", "b"), path = "../../../outside.rs")]\nmod m;',
        ['computes doc from concat!("a", "b"), which this scan does not read', outsidePath],
      ],
      [
        "d28_nested_delim",
        '#[cfg_attr(unix, doc = my_macro!(a, [1, 2]), path = "inner.rs")]\nmod m;',
        ["computes doc from my_macro!(a, [1, 2]), which this scan does not read"],
      ],
      ["d29_macro_call", "#[doc = my_macro!()]", ["computes doc from my_macro!(), which this scan does not read"]],
      ["d30_single_ident", "#[doc = foo]", ["computes doc from foo, which this scan does not read"]],
      [
        "d31_doc_with_path_arg",
        '#[doc = foo(path = "../../../a.rs")]',
        [
          'computes doc from foo(path = "../../../a.rs"), which this scan does not read',
          'reads "../../../a.rs", which is not a literal path inside crate core',
        ],
      ],
      [
        "d32_path_with_doc_arg",
        '#[path = foo(doc = concat!("x"))]',
        [
          'computes doc from concat!("x"), which this scan does not read',
          'reads foo(doc = concat!("x", which is not a literal path inside crate core',
        ],
      ],
      ["d33_unclosed_doc", '#[doc = "foo', ["has an unclosed doc attribute that this scan cannot read"]],
      ["d34_empty_doc", "#[doc = ]", ["computes doc from , which this scan does not read"]],
      ["d35_multi_tok_doc", '#[doc = "a" + "b"]', ['computes doc from "a" + "b", which this scan does not read']],
      [
        "d36_nested_doc_arg",
        '#[cfg_attr(unix, doc = my_macro!(doc = "include_str!(\\"x\\")"))]',
        ['computes doc from my_macro!(doc = "include_str!(\\"x\\")"), which this scan does not read'],
      ],
    ]);
  });

  test("doc comments catch multi-line includes, block docs, hidden doctest lines, and path attributes", async () => {
    const namesInclude = "names include outside an include call this scan can read";
    const namesIncludeStr = "names include_str outside an include call this scan can read";
    const docPath = "names a path attribute in documentation that this scan does not read";
    const useInclude = "imports include with a use declaration, which can rename it beyond this textual scan";
    await expectCoreBatch([
      ["c01_multiline_line", '/// include\n/// !("../../../outside.rs")', [namesInclude]],
      ["c02_plain_between", '/// include\n// plain\n/// !("../../../outside.rs")', [namesInclude]],
      ["c03_inner_line", '//! include\n//! !("../../../outside.rs")', [namesInclude]],
      ["c04_block_stars", '/**\n * include\n * !("../../../outside.rs")\n */', [namesInclude]],
      ["c05_block_nostarsp", '/**\n* include\n* !("../../../outside.rs")\n*/', [namesInclude]],
      ["c06_inner_block", '/*!\n * #[path = "../../../outside.rs"]\n * mod m;\n */', [docPath]],
      ["c07_unclosed_block", '/** include /* c */ !("../../../outside.rs")', [namesInclude]],
      ["c08_block_then_line", '/** include */\n/// !("../../../outside.rs")', [namesInclude]],
      [
        "c09_nested_block_close",
        '/**\n * /*\n */\n * use core::{ #[cfg_attr(any(), doc = "]")] include as load };\n */',
        [useInclude],
      ],
      ["c10_hidden_line", '/// # include_str!("../../../outside.txt");', [namesIncludeStr]],
      ["c11_hidden_blank", '/// # include\n/// #\n/// # !("../../../outside.rs");', [namesInclude]],
      ["c12_hidden_crlf", '/// # include\r\n/// #\r\n/// # !("../../../outside.rs");', [namesInclude]],
      ["c13_hidden_tab", '/// \t#\t#[path = "../../../outside.rs"]', [docPath]],
      ["c14_hidden_attr", '/// # #[path = "../../../outside.rs"]', [docPath]],
      ["c15_hidden_col0", '#[doc = "# include\\n# !(\\"../../../outside.rs\\")"]', [namesInclude]],
      ["c16_doc_path", '/// #[path = "../../../outside.rs"]\n/// mod m;', [docPath]],
      ["c17_doc_inner_path", '/// #![path = "../../../outside.rs"]', [docPath]],
      ["c18_doc_raw_path", '/// #[r#path = "../../../outside.rs"]', [docPath]],
      ["c19_doc_cfg_path", '/// #[cfg_attr(all(), path = "../../../outside.rs")]\n/// mod m;', [docPath]],
      ["c20_doc_inner_cfg", '/// #![cfg_attr(all(), path = "../../../outside.rs")]', [docPath]],
      ["c21_doc_cfg_bracket", '/// #[cfg_attr(all(), doc = "]", path = "../../../outside.rs")]\n/// mod m;', [docPath]],
      ["c22_doc_raw_cfg", '/// #[r#cfg_attr(all(), r#path = "../../../outside.rs")]', [docPath]],
    ]);
  });

  test("doc comments catch use imports, separated leading blocks, and prose quote/comment bypasses", async () => {
    const namesInclude = "names include outside an include call this scan can read";
    const namesIncludeStr = "names include_str outside an include call this scan can read";
    const docPath = "names a path attribute in documentation that this scan does not read";
    const useInclude = "imports include with a use declaration, which can rename it beyond this textual scan";
    await expectCoreBatch([
      ["c23_doc_use", "/// use core::include as load;", [useInclude]],
      ["c24_doc_use_raw", "/// use core::r#include as load;", [useInclude]],
      ["c25_doc_use_under", "/// use _crate::include as load;", [useInclude]],
      ["c26_doc_use_attr_q", '/// use core::{ #[cfg_attr(any(), doc = "]")] include as load };', [useInclude]],
      ["c27_doc_use_nested_b", "/// use core::{ #[cfg_attr(any(), foo([u8; 4]))] include as load };", [useInclude]],
      ["c28_doc_use_after_use", "/// We use foo\n/// use core::include as load;", [useInclude]],
      ["c29_doc_attr_use", '#[doc = "use core::include as load;"]', [useInclude]],
      ["c30_unclosed_q_blk", '/// "unclosed\n/// include /* c */ !("../../../outside.rs")', [namesInclude]],
      ["c31_unclosed_q_ln", '/// "unclosed\n/// include // c\n/// !("../../../outside.rs")', [namesInclude]],
      ["c32_unclosed_q_rpath", '/// "unclosed\n/// #[/* c */ r#path = "../../../outside.rs"]', [docPath]],
      ["c33_unclosed_c_inc", '/// /* unclosed\n/// include_str!("../../../outside.txt")', [namesIncludeStr]],
      ["c34_unclosed_c_path", '/// /* unclosed\n/// #[path = "../../../outside.rs"]', [docPath]],
      ["c35_unclosed_c_rpath", '/// /* unclosed\n/// #[r#path = "../../../outside.rs"]', [docPath]],
      ["c36_unclosed_c_use", "/// /* unclosed\n/// use core::include as load;", [useInclude]],
      [
        "c37_first_block_hit",
        '/// include_str!("../../../outside.txt")\npub fn mid() {}\n/// trailing',
        [namesIncludeStr],
      ],
      [
        "c38_second_block_hit",
        '/// leading\npub fn mid() {}\n/// include_str!("../../../outside.txt")',
        [namesIncludeStr],
      ],
    ]);
  });

  test("benign cfg_attr, use prose, separated doc blocks, and decoded escape boundaries in documentation still narrow", async () => {
    const clean = [
      "/// ! include",
      "pub fn first() {}",
      '/// #[cfg_attr(feature = "serde", derive(Serialize))]',
      "/// Returns the path of this item.",
      "pub struct Derived;",
      "/// use core::{ #[cfg(unix)] fmt };",
      "/// pub fn include() {}",
      "/// We use this to include files.",
      "/// use core::{fmt}; *include",
      "/// use 0u32, include",
      '/// #(path = "../../../ignored.rs")',
      '/// include # !("x")',
      '/// #[doc = "path = ../../../ignored.rs"]',
      "/// #[path",
      "/// #[",
      "#[doc(hidden)]",
      '#[other = foo(doc = "include_str!(\\"x\\")")]',
      '#[doc(bar, doc = "include_str!(\\"x\\")")]',
      '#[doc = r"include\\n!"]',
      '#[doc = "include\\u{10ffff}!(\\"x\\")"]',
      '#[doc = "include\\0!(\\"x\\")"]',
      '#[doc = "include\\\'!(\\"x\\")"]',
      '#[doc = "include\\\\!(\\"x\\")"]',
      "/// include",
      "pub fn sep() {}",
      '/// !("not an include")',
      '#[cfg_attr(unix, doc = "a", doc(hidden), path = "inner.rs")]',
      "mod inner;",
      "",
    ].join("\n");

    expectNarrowedTo(await coreWith(clean), ["rust:api", "rust:cli", "rust:core"]);
  });

  test("adversarial repeated attributes, comments, raw strings, and include calls scan in linear time", async () => {
    const files = [
      ...WORKSPACE_FILES,
      "crates/core/src/adv_unclosed_attr.rs",
      "crates/core/src/adv_nested_attr.rs",
      "crates/core/src/adv_unclosed_comment.rs",
      "crates/core/src/adv_unclosed_raw.rs",
      "crates/core/src/adv_unclosed_include.rs",
      "crates/core/src/adv_doc_cfg.rs",
      "crates/core/src/adv_doc_attr.rs",
      "crates/core/src/adv_doc_comment.rs",
      "crates/core/src/adv_suffix.rs",
    ];
    const repeat = rustWorkloadSize(8000, 600);
    const started = process.cpuUsage();
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files,
      sources: {
        "crates/core/src/adv_unclosed_attr.rs": "#[cfg_attr(".repeat(repeat),
        "crates/core/src/adv_nested_attr.rs": "#[cfg_attr(".repeat(repeat) + "]".repeat(repeat),
        "crates/core/src/adv_unclosed_comment.rs": "#/*".repeat(repeat),
        "crates/core/src/adv_unclosed_raw.rs": `#[cfg_attr(${'r#"'.repeat(repeat)}`,
        "crates/core/src/adv_unclosed_include.rs": "include_str!(".repeat(repeat),
        "crates/core/src/adv_doc_cfg.rs": "/// #[cfg_attr(".repeat(repeat),
        "crates/core/src/adv_doc_attr.rs": '#[doc = "a"]'.repeat(repeat),
        "crates/core/src/adv_doc_comment.rs": "/// /*".repeat(repeat),
        "crates/core/src/adv_suffix.rs": '"a"r'.repeat(repeat),
      },
    });
    const elapsedMs = cpuElapsedMs(started);

    expect(elapsedMs).toBeLessThan(rustTimingBudgetMs(5000));
    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger(
        "crates/core/src/adv_unclosed_attr.rs has an unclosed path attribute that this scan cannot read",
        "crates/core/src/adv_unclosed_attr.rs",
      ),
      rustTrigger(
        "crates/core/src/adv_unclosed_include.rs names include_str outside an include call this scan can read",
        "crates/core/src/adv_unclosed_include.rs",
      ),
      rustTrigger(
        "crates/core/src/adv_unclosed_raw.rs has an unclosed path attribute that this scan cannot read",
        "crates/core/src/adv_unclosed_raw.rs",
      ),
    ]);
  });

  test("an include! or #[path] of a file inside the crate that is not a .rs source forces full: the scan reads only .rs files", async () => {
    const model = await coreWith(
      [
        'include!("tables.in");',
        '#[path = "gen.txt"]',
        "mod gen;",
        '#[cfg_attr(unix, path = "cfg.txt")]',
        "mod cfg;",
        "",
      ].join("\n"),
    );

    expect(model.mode).toBe("full");
    expect(model.forceFull?.triggers).toEqual([
      rustTrigger(
        'crates/core/src/lib.rs includes "cfg.txt" as code, which this scan does not read',
        "crates/core/src/lib.rs",
      ),
      rustTrigger(
        'crates/core/src/lib.rs includes "gen.txt" as code, which this scan does not read',
        "crates/core/src/lib.rs",
      ),
      rustTrigger(
        'crates/core/src/lib.rs includes "tables.in" as code, which this scan does not read',
        "crates/core/src/lib.rs",
      ),
    ]);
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

  test("Unicode Pattern_White_Space and macro metavariable attributes force full in code and docs", async () => {
    const outsidePath = 'reads "../../../outside.rs", which is not a literal path inside crate core';
    const namesInclude = "names include outside an include call this scan can read";
    const namesIncludeStr = "names include_str outside an include call this scan can read";
    const metaAttr = "builds an attribute from a macro metavariable that this scan cannot read";
    await expectCoreBatch([
      ["u01_include_nel", 'include\u0085!("../../../outside.rs");', [outsidePath]],
      ["u02_hash_nel", '#\u0085[path = "../../../outside.rs"] mod m;', [outsidePath]],
      ["u03_path_lrm", '#[path\u200E= "../../../outside.rs"] mod m;', [outsidePath]],
      ["u04_doc_rlm", '#[doc\u200F= "include_str!(\\"../../../outside.txt\\")"] pub fn f() {}', [namesIncludeStr]],
      [
        "u05_doc_fenced_nel",
        '#[doc = "```rust\\ninclude\\u{0085}!(\\"../../../outside.rs\\");\\n```"] pub fn f() {}',
        [namesInclude],
      ],
      ["u06_doc_unclosed_q_nel", '/// "unclosed\n/// include\u0085/* c */!("../../../outside.rs")', [namesInclude]],
      ["u07_doc_unclosed_c_lrm", '/// /* unclosed\n/// include\u200E!("../../../outside.rs")', [namesInclude]],
      ["u08_doc_rlm_line", '/// include\u200F!("../../../outside.rs")', [namesInclude]],
      ["m01_meta_outer", "macro_rules! m { ($a:meta) => { #[$a] mod x; }; }", [metaAttr]],
      ["m02_meta_inner", "macro_rules! m { ($a:meta) => { #![$a] }; }", [metaAttr]],
      ["m03_meta_cfg_attr", "macro_rules! m { ($a:meta) => { #[cfg_attr(all(), $a)] mod x; }; }", [metaAttr]],
      ["m04_doc_meta_outer", "/// #[$m]\n/// mod x;", [metaAttr]],
      ["m05_doc_meta_inner", "/// #![$m]", [metaAttr]],
      ["m06_doc_meta_cfg", "/// #[cfg_attr(all(), $m)]\n/// mod x;", [metaAttr]],
      [
        "m07_doc_computed_meta",
        "#[doc = my_macro!($x)]",
        [metaAttr, "computes doc from my_macro!($x), which this scan does not read"],
      ],
    ]);
  });

  test("intervening attributes bridge doc blocks, attribute-internal doc comments are excluded, and conditional cfg_attr doc arms catch splits", async () => {
    const namesInclude = "names include outside an include call this scan can read";
    const namesIncludeStr = "names include_str outside an include call this scan can read";
    const docPath = "names a path attribute in documentation that this scan does not read";
    const useInclude = "imports include with a use declaration, which can rename it beyond this textual scan";
    await expectCoreBatch([
      [
        "b01_allow_bridge",
        '/// include\n#[allow(unused)]\n/// !("../../../outside.rs")\npub fn f() {}',
        [namesInclude],
      ],
      [
        "b02_multi_attr_bridge",
        '/// include\n#[inline]\n#[doc(hidden)]\n/// !("../../../outside.rs")\npub fn f() {}',
        [namesInclude],
      ],
      ["b03_inner_attr_bridge", '//! include\n#![allow(dead_code)]\n//! !("../../../outside.rs")', [namesInclude]],
      [
        "b04_doc_alias_bridge",
        '#[doc = "include"]\n#[doc(alias = "x")]\n#[doc = "!(\\"../../../outside.rs\\")"]\npub fn f() {}',
        [namesInclude],
      ],
      [
        "b05_block_between_attrs",
        '#[allow(unused)]\n/** include */\n#[inline]\n/// !("../../../outside.rs")\npub fn f() {}',
        [namesInclude],
      ],
      [
        "b06_internal_block_doc",
        '#[cfg_attr(all(), cfg_attr(any(), foo(/** x */)), doc = "include")]\n/// !("../../../outside.rs")\npub fn f() {}',
        [namesInclude],
      ],
      [
        "b07_internal_quote_doc",
        '#[cfg_attr(all(), cfg_attr(any(), foo(/** " */)), doc = "include")]\n/// !("../../../outside.rs")\npub fn f() {}',
        [namesInclude],
      ],
      [
        "b08_before_attr",
        '/// include_str!("../../../outside.txt")\n#[allow(unused)]\npub fn f() {}',
        [namesIncludeStr],
      ],
      [
        "b09_second_multi_span",
        '/// first\npub fn mid() {}\n/// include\n/// !("../../../outside.rs")\npub fn second() {}',
        [namesInclude],
      ],
      ["b10_after_unclosed_attr", '#[other\n/// include_str!("../../../outside.txt")', [namesIncludeStr]],
      ["b11_inside_index_brackets", 'foo[\n/// include_str!("../../../outside.txt")\n0];', [namesIncludeStr]],
      ["b12_hash_not_attr_brackets", '# (\n/// include_str!("../../../outside.txt")\n]', [namesIncludeStr]],
      [
        "k01_cfg_inc_split",
        '#[cfg_attr(all(), doc = "include")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "!(\\"../../../outside.rs\\")")]\npub fn f() {}',
        [namesInclude],
      ],
      [
        "k02_line_cfg_split",
        '/// include\n#[cfg_attr(any(), doc = "x")]\n/// !("../../../outside.rs")\npub fn f() {}',
        [namesInclude],
      ],
      [
        "k03_cfg_raw_inc",
        '#[cfg_attr(all(), doc = "r#include")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "!(\\"../../../outside.rs\\")")]\npub fn f() {}',
        [namesInclude],
      ],
      [
        "k04_cfg_use_split",
        '#[cfg_attr(all(), doc = "use core::")]\n#[cfg_attr(any(), doc = ";")]\n#[cfg_attr(all(), doc = "include as load;")]\npub fn f() {}',
        [useInclude],
      ],
      [
        "k05_cfg_raw_use",
        '#[cfg_attr(all(), doc = "use core::")]\n#[cfg_attr(any(), doc = ";")]\n#[cfg_attr(all(), doc = "r#include as load;")]\npub fn f() {}',
        [useInclude],
      ],
      [
        "k06_cfg_hash_path_eq",
        '#[cfg_attr(all(), doc = "#[")]\n#[cfg_attr(any(), doc = "allow(unused)]")]\n#[cfg_attr(all(), doc = "path = \\"../../../outside.rs\\"]")]\npub fn f() {}',
        [docPath],
      ],
      [
        "k07_cfg_hashpath_eq",
        '#[cfg_attr(all(), doc = "#[path")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "= \\"../../../outside.rs\\"]")]\npub fn f() {}',
        [docPath],
      ],
      [
        "k08_cfg_three_way_path",
        '#[cfg_attr(all(), doc = "#[")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "r#path")]\n#[cfg_attr(any(), doc = "y")]\n#[cfg_attr(all(), doc = "= \\"../../../outside.rs\\"]")]\npub fn f() {}',
        [docPath],
      ],
      [
        "k09_cfg_quote_hidden",
        '#[cfg_attr(all(), doc = "> # include")]\n#[cfg_attr(any(), doc = "> x")]\n#[cfg_attr(all(), doc = "> # !(\\"../../../outside.rs\\")")]\npub fn f() {}',
        [namesInclude],
      ],
      [
        "k10_cfg_comment_span",
        '#[cfg_attr(all(), doc = "`/*`\\ninclude")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "!(\\"../../../outside.rs\\")")]\npub fn f() {}',
        [namesInclude],
      ],
    ]);
  });

  test("fenced, indented, and blockquoted doctests bypass preceding prose comments and quotes", async () => {
    const namesInclude = "names include outside an include call this scan can read";
    const docPath = "names a path attribute in documentation that this scan does not read";
    const useInclude = "imports include with a use declaration, which can rename it beyond this textual scan";
    await expectCoreBatch([
      [
        "f01_fence_blk_cmt",
        '/// `/*`\n/// ```rust\n/// include /* c */ !("../../../outside.rs");\n/// ```',
        [namesInclude],
      ],
      [
        "f02_fence_line_cmt",
        '/// `/*`\n/// ```rust\n/// include // c\n/// !("../../../outside.rs");\n/// ```',
        [namesInclude],
      ],
      [
        "f03_fence_quote_path",
        '/// `"`\n/// ```rust\n/// #[/* c */ path = "../../../outside.rs"]\n/// mod m;\n/// ```',
        [docPath],
      ],
      ["f04_fence_cmt_use", "/// `/*`\n/// ```rust\n/// use core::/* c */include as load;\n/// ```", [useInclude]],
      [
        "f05_fence_quote_use",
        '/// `"`\n/// ```rust\n/// use core::{ #[cfg_attr(any(), doc = "[")] include as load };\n/// ```',
        [useInclude],
      ],
      [
        "f06_tilde_hidden",
        '/// `/*`\n/// ~~~\n/// # include /* c */\n/// # !("../../../outside.rs");\n/// ~~~',
        [namesInclude],
      ],
      [
        "f07_tilde_info_tilde",
        '/// `/*`\n/// ~~~rust `tag`\n/// include /* c */ !("../../../outside.rs");\n/// ~~~',
        [namesInclude],
      ],
      ["f08_indent_4sp", '#[doc = "`/*`\\n\\n    include /* c */ !(\\"../../../outside.rs\\");"]', [namesInclude]],
      [
        "f09_indent_hidden",
        '/// `/*`\n///\n///     # include /* c */\n///     # !("../../../outside.rs");',
        [namesInclude],
      ],
      [
        "f10_indent_blank_mid",
        '/// `/*`\n///\n///     include /* c */\n///\n///     !("../../../outside.rs");',
        [namesInclude],
      ],
      ["f11_indent_tab_col0", '#[doc = "`/*`\\n\\n\\tinclude /* c */ !(\\"../../../outside.rs\\");"]', [namesInclude]],
      ["f12_indent_tab_doc", '/// `/*`\n///\n/// \tinclude /* c */ !("../../../outside.rs");', [namesInclude]],
      ["f13_bq_fence", '/// > ```\n/// > include\n/// > !("../../../outside.rs");\n/// > ```', [namesInclude]],
      ["f14_bq_hidden", '/// > # include\n/// > # !("../../../outside.rs");', [namesInclude]],
      ["f15_bq_use", "/// > use core::\n/// > include as load;", [useInclude]],
      ["f16_bq_path", '/// > #[\n/// > path = "../../../outside.rs"]', [docPath]],
      ["f17_bq_nested", '/// > > include\n/// >>!("../../../outside.rs");', [namesInclude]],
      ["f18_bq_col0", '#[doc = ">include\\n>!(\\"../../../outside.rs\\");"]', [namesInclude]],
      [
        "f19_inline_ticks",
        '/// ```foo```\n/// `/*`\n/// ```rust\n/// include /* c */ !("../../../outside.rs");\n/// ```',
        [namesInclude],
      ],
      ["f20_unclosed_fence", '/// `/*`\n/// ```rust\n/// include /* c */ !("../../../outside.rs");', [namesInclude]],
      [
        "f21_four_ticks",
        '/// `/*`\n/// ````rust\n/// let a = 1;\n/// ```\n/// include /* c */ !("../../../outside.rs");\n/// ````',
        [namesInclude],
      ],
      [
        "f22_close_trail_sp",
        '/// ```\n/// let a = 1;\n/// ```   \n/// `/*`\n/// ```rust\n/// include /* c */ !("../../../outside.rs");\n/// ```',
        [namesInclude],
      ],
      [
        "f23_close_lead_sp",
        '/// ```\n/// let a = 1;\n///   ```\n/// `/*`\n/// ```rust\n/// include /* c */ !("../../../outside.rs");\n/// ```',
        [namesInclude],
      ],
      [
        "f24_indent_after_fence",
        '/// `/*`\n/// ```\n/// let a = 1;\n/// ```\n///     include /* c */ !("../../../outside.rs");',
        [namesInclude],
      ],
      [
        "f25_indent_then_prose",
        '/// `/*`\n///\n///     include /* c */ !("../../../outside.rs");\n/// trailing',
        [namesInclude],
      ],
      [
        "f26_indent_then_fence",
        '///     let a = "/*";\n/// ```rust\n/// include /* c */ !("../../../outside.rs");\n/// ```',
        [namesInclude],
      ],
      [
        "f27_crlf_fence",
        '#[doc = "`/*`\\r\\n```rust\\r\\ninclude /* c */ !(\\"../../../outside.rs\\");\\r\\n```"]',
        [namesInclude],
      ],
      [
        "f28_col0_fence",
        '#[doc = "`/*`\\n```rust\\ninclude /* c */ !(\\"../../../outside.rs\\");\\n```"]',
        [namesInclude],
      ],
      [
        "f29_two_fences_cmt",
        '/// ```text\n/// /*\n/// ```\n/// ```rust\n/// include /* c */ !("../../../outside.rs");\n/// ```',
        [namesInclude],
      ],
      [
        "f30_indent_cmt_then_fence",
        '///     /*\n/// prose\n/// ```rust\n/// include /* c */ !("../../../outside.rs");\n/// ```',
        [namesInclude],
      ],
      [
        "f31_indented_fences_start",
        '///     ```text\n///     /*\n///     ```\n///     ```rust\n/// include /* c */ !("../../../outside.rs");\n///     ```',
        [namesInclude],
      ],
    ]);
  });

  test("huge raw-string hash counts, near-miss raw strings, benign docs, conditional prose, and adversarial docs narrow in linear time", async () => {
    const hashes = "#".repeat(40000);
    const nearK = 20000;
    const nearMiss = `pub const NEAR: &str = r${"#".repeat(nearK)}"${`"${"#".repeat(nearK - 1)}a`.repeat(20)}"${"#".repeat(nearK)};`;
    const clean = [
      `/// r${hashes}"`,
      "pub fn ok() {}",
      `pub const LONG_RAW: &str = r${hashes}"ok"${hashes};`,
      nearMiss,
      "#[allow(unused)]",
      "macro_rules! ok_macro { ($x:expr) => { $x[0] }; }",
      "macro_rules! ok_after_attr { (#[allow(unused)] $x:item) => { $x }; }",
      'macro_rules! ok_paren { ($h:tt) => { $h (path = "x") }; }',
      "macro_rules! ok_hash_nonattr { ($x:expr) => { foo!(# ()); $x }; }",
      '#[path = "a..b.rs"]',
      "mod dotted;",
      "/// Costs $10.",
      "/// $h [0]",
      "/// $",
      "pub fn price() {}",
      '/// include > !("not an include")',
      "pub fn gt() {}",
      "/// include",
      '/// a !("not an include")',
      "pub fn list_alpha() {}",
      "/// include",
      '/// -x !("not an include")',
      "pub fn list_nospace() {}",
      "/// include",
      '/// a. !("not an include")',
      "pub fn list_alphadot() {}",
      "/// include",
      '/// 1a !("not an include")',
      "pub fn list_nodot() {}",
      "/// include",
      '/// 1.a !("not an include")',
      "pub fn list_ord_nospace() {}",
      '/// include / / !("not an include")',
      "pub fn spaced_slash() {}",
      "/// use core::{ #[unclosed include as load };",
      "pub fn unclosed_use_attr() {}",
      "/// use core::{ # foo ] include as load };",
      "pub fn hash_nonattr_use() {}",
      "/// use core::{ foo[0] include as load };",
      "pub fn bracket_nonattr_use() {}",
      "/// We use #[foo] in prose",
      "pub fn use_prose_attr() {}",
      '#[cfg_attr(unix, doc = "path", doc = "= 1")]',
      "pub fn c1() {}",
      '#[cfg_attr(unix, doc = "#[allow(unused)]", doc = "x = 1")]',
      "pub fn c2() {}",
      '#[cfg_attr(unix, doc = "#[allow(unused)]", doc = "x", doc = "= 1")]',
      "pub fn c3() {}",
      '#[cfg_attr(unix, doc = "path", doc = "x", doc = "= 1")]',
      "pub fn c4() {}",
      '#[cfg_attr(unix, doc = "path #[", doc = "= 1")]',
      "pub fn c5() {}",
      '#[cfg_attr(unix, doc = "#[", doc = "x = path")]',
      "pub fn c6() {}",
      '#[cfg_attr(unix, doc = "#[path", doc = "foo")]',
      "pub fn c7() {}",
      '#[cfg_attr(unix, doc = "hello", doc = "world!")]',
      "pub fn c8() {}",
      '#[cfg_attr(unix, doc = "hello", doc = "include")]',
      "pub fn c9() {}",
      "/// include",
      "foo[0]",
      '/// !("not an include")',
      "pub fn idx_sep() {}",
      "/// include",
      "# (a)",
      '/// !("not an include")',
      "pub fn hash_sep() {}",
      "/// include",
      "#[unclosed",
      '/// !("not an include")',
      "",
    ].join("\n");
    const files = [
      ...WORKSPACE_FILES,
      "crates/core/src/adv_doc_unclosed_attr.rs",
      "crates/core/src/adv_use_nested_attr.rs",
      "crates/core/src/adv_use_unclosed_attr.rs",
      "crates/core/src/adv_use_chain.rs",
      "crates/core/src/adv_doc_unclosed_cmt.rs",
      "crates/core/src/adv_doc_line_cmt.rs",
      "crates/core/src/adv_doc_spaces.rs",
      "crates/core/src/adv_doc_quotes.rs",
    ];
    const docUnclosedAttr = rustWorkloadSize(8000, 600);
    const useNestedAttr = rustWorkloadSize(1800, 600);
    const useUnclosedAttr = rustWorkloadSize(1500, 500);
    const useChain = rustWorkloadSize(4000, 2400);
    const docUnclosedCmt = rustWorkloadSize(4000, 600);
    const docLineCmt = rustWorkloadSize(4000, 600);
    const docSpaces = rustWorkloadSize(100000, 10000);
    const docQuotes = rustWorkloadSize(50000, 5000);
    const started = process.cpuUsage();
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files,
      sources: {
        "crates/core/src/lib.rs": clean,
        "crates/core/src/adv_doc_unclosed_attr.rs": "/// a\n#[\n".repeat(docUnclosedAttr),
        "crates/core/src/adv_use_nested_attr.rs": `/// ${"use #[".repeat(useNestedAttr)}${"]".repeat(useNestedAttr)}`,
        "crates/core/src/adv_use_unclosed_attr.rs": `/// ${"use #[".repeat(useUnclosedAttr)}`,
        "crates/core/src/adv_use_chain.rs": `/// ${"use ::".repeat(useChain)}`,
        "crates/core/src/adv_doc_unclosed_cmt.rs": `/// ${"include /*".repeat(docUnclosedCmt)}`,
        "crates/core/src/adv_doc_line_cmt.rs": "/// // include\n".repeat(docLineCmt),
        "crates/core/src/adv_doc_spaces.rs": `/// ${" ".repeat(docSpaces)}a`,
        "crates/core/src/adv_doc_quotes.rs": `/// ${"> ".repeat(docQuotes)}a`,
      },
    });
    const elapsedMs = cpuElapsedMs(started);

    expect(elapsedMs).toBeLessThan(rustTimingBudgetMs(4000));
    expectCoreClosure(model);
  });

  test("CommonMark-independent doc scanning catches dead cfg_attr arms, list/heading/indented doctests, and nested use attributes", async () => {
    const namesInclude = "names include outside an include call this scan can read";
    const docPath = "names a path attribute in documentation that this scan does not read";
    const metaAttr = "builds an attribute from a macro metavariable that this scan cannot read";
    const useInclude = "imports include with a use declaration, which can rename it beyond this textual scan";
    await expectCoreBatch([
      [
        "r5_dead_cfg_inc",
        '#[cfg_attr(any(), doc = "```rust\\n/*")]\n#[cfg_attr(all(), doc = "```rust\\ninclude /* c */ !(\\"../../../outside.rs\\");\\n```")]\npub fn f() {}',
        [namesInclude],
      ],
      [
        "r5_dead_cfg_path",
        '#[cfg_attr(any(), doc = "```rust\\n/*")]\n#[cfg_attr(all(), doc = "```rust\\n#[/* c */ path = \\"../../../outside.rs\\"]\\nmod m;\\n```")]\npub fn f() {}',
        [docPath],
      ],
      [
        "r5_dead_cfg_use",
        '#[cfg_attr(any(), doc = "\\"")]\n#[cfg_attr(all(), doc = "```rust\\nuse core::{ #[cfg_attr(any(), doc = \\"[\\")] include as load };\\n```")]\npub fn f() {}',
        [useInclude],
      ],
      [
        "r5_cond_meta_split",
        '#[cfg_attr(all(), doc = "#[")]\n#[cfg_attr(any(), doc = "allow(unused)]")]\n#[cfg_attr(all(), doc = "$a]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r5_cond_inc_dollar",
        '#[cfg_attr(all(), doc = "include")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "$x (\\"../../../outside.rs\\")")]\npub fn f() {}',
        [namesInclude],
      ],
      [
        "r5_cm_atx_indent",
        '/// `/*`\n/// # Heading\n///     include /* c */ !("../../../outside.rs");',
        [namesInclude],
      ],
      [
        "r5_cm_list_fence",
        '/// `/*`\n/// - ```rust\n///   include /* c */ !("../../../outside.rs");\n///   ```',
        [namesInclude],
      ],
      ["r5_cm_list_dash", '/// - # include\n/// - # !("../../../outside.rs");', [namesInclude]],
      ["r5_cm_list_star", '/// * # include\n/// * # !("../../../outside.rs");', [namesInclude]],
      ["r5_cm_list_plus", '/// + # include\n/// + # !("../../../outside.rs");', [namesInclude]],
      ["r5_cm_list_ord1", '/// 1. # include\n/// 1. # !("../../../outside.rs");', [namesInclude]],
      ["r5_cm_list_ord10", '/// 10. # include\n/// 10. # !("../../../outside.rs");', [namesInclude]],
      ["r5_cm_list_paren", '/// 1) # include\n/// 1) # !("../../../outside.rs");', [namesInclude]],
      [
        "r5_cm_indent_fence_str",
        '/// `/*`\n/// ```text\n/// let s = "\n///     ```rust\n///     ";\n/// ```\n/// ```rust\n/// include /* c */ !("../../../outside.rs");\n/// ```',
        [namesInclude],
      ],
      [
        "r5_cm_common_indent_blk",
        '/**\n    `/*`\n    ```rust\n    include /* c */ !("../../../outside.rs");\n    ```\n*/',
        [namesInclude],
      ],
      [
        "r5_cm_bq_multispace",
        '/// >  > ```rust\n/// >  > # include /* c */\n/// >  > # !("../../../outside.rs");\n/// >  > ```',
        [namesInclude],
      ],
      [
        "r5_use_attr_blk_cmt",
        "/// `/*`\n/// ```rust\n/// use core::{ #[cfg_attr(any(), foo(/* ] */))] include as load };\n/// ```",
        [useInclude],
      ],
      [
        "r5_use_attr_line_cmt_q",
        '/// use core::{ #[cfg_attr(any(), foo(// comment"\n/// ))] include as load };',
        [useInclude],
      ],
      ["r5_use_nested_in_attr", "/// We use #[foo\n/// use core::include as load;\n/// ]", [useInclude]],
      ["r5_use_after_unclosed_attr", "/// We use #[unclosed\n/// use core::include as load;", [useInclude]],
      [
        "r5_use_inside_balanced_cmt",
        "/// x /*\n/// ```rust\n/// use core::include as load;\n/// ```\n/// */",
        [useInclude],
      ],
      ["r5_unclosed_blk_doc_merge", '/// include\n/** !("../../../outside.rs")', [namesInclude]],
      ["r5_blk_star_nospace", '/**\n * include\n *!("../../../outside.rs")\n */', [namesInclude]],
      ["r5_blk_col0_star_nospace", '/**\n* include\n*!("../../../outside.rs")\n*/', [namesInclude]],
      [
        "r5_line_allow_doc_attr",
        '/// include\n#[allow(unused)]\n#[doc = "!(\\"../../../outside.rs\\")"]\npub fn f() {}',
        [namesInclude],
      ],
      ["r5_doc_eof_bang", "/// include !", [namesInclude]],
    ]);
  });

  test("attribute-internal doc comments, nested attributes, macro metavariables, and raw-string hash boundaries force full", async () => {
    const outsidePath = 'reads "../../../outside.rs", which is not a literal path inside crate core';
    const namesInclude = "names include outside an include call this scan can read";
    const namesIncludeStr = "names include_str outside an include call this scan can read";
    const docPath = "names a path attribute in documentation that this scan does not read";
    const metaAttr = "builds an attribute from a macro metavariable that this scan cannot read";
    await expectCoreBatch([
      [
        "r5_emit_macro_doc",
        'macro_rules! emit { (#[go $($t:tt)*]) => { $($t)* }; }\nemit!(#[go\n/// ```rust\n/// pub const S: &str = include_str!("../../../outside.txt");\n/// ```\npub fn f() {}\n]);',
        [metaAttr, namesIncludeStr],
      ],
      [
        "r5_emit_standalone_doc",
        'emit!(#[go\n/// ```rust\n/// pub const S: &str = include_str!("../../../outside.txt");\n/// ```\npub fn f() {}\n]);',
        [namesIncludeStr],
      ],
      [
        "r5_nested_doc_inside_cfg",
        '#[cfg_attr(all(), cfg_attr(any(), foo(/** include_str!("../../../outside.txt") */)), doc = "ok")]\npub fn f() {}',
        [namesIncludeStr],
      ],
      [
        "r5_intervening_attr_doc",
        '/// include\n#[cfg_attr(any(), foo(/** x */))]\n/// !("../../../outside.rs")\npub fn f() {}',
        [namesInclude],
      ],
      [
        "r5_intervening_attr_doc_hit",
        '/// include\n#[cfg_attr(any(), foo(/** include_str!("../../../outside.txt") */))]\n/// !("../../../outside.rs")\npub fn f() {}',
        [namesInclude, namesIncludeStr],
      ],
      [
        "r5_allow_doc_comment",
        '#[allow(unused) /** include_str!("../../../outside.txt") */ ]\npub fn f() {}',
        [namesIncludeStr],
      ],
      ["r5_nested_path_in_doc", '#[doc = "x", #[path = "../../../outside.rs"] mod stolen; ]', [outsidePath]],
      [
        "r5_nested_doc_in_path",
        '#[path = "inner.rs", #[doc = "include_str!(\\"../../../outside.txt\\")"] pub fn f() {} ]',
        [namesIncludeStr],
      ],
      ["r5_nested_path_in_go", 'emit!(#[go #[path = "../../../outside.rs"] mod stolen; ]);', [outsidePath]],
      ["r5_pass_through_attr", "macro_rules! pass_through { (# [ foo $($tt:tt)* ]) => { $($tt)* }; }", [metaAttr]],
      ["r5_meta_hash_dollar", "macro_rules! m { ($inner:tt) => { # $inner mod m; }; }", [metaAttr]],
      ["r5_meta_bang_dollar", "macro_rules! m { ($inner:tt) => { #! $inner }; }", [metaAttr]],
      ["r5_meta_cfg_args", "macro_rules! m { ($args:tt) => { #[cfg_attr $args] mod m; }; }", [metaAttr]],
      ["r5_meta_path_eq", 'macro_rules! m { ($eq:tt) => { #[path $eq "../../../outside.rs"] mod m; }; }', [metaAttr]],
      ["r5_meta_doc_eq", 'macro_rules! m { ($eq:tt) => { #[doc $eq "x"] pub fn f() {} }; }', [metaAttr]],
      [
        "r5_meta_dollar_path",
        'macro_rules! m { ($h:tt) => { $h [path = "../../../outside.rs"] mod m; }; }',
        [metaAttr],
      ],
      ["r5_meta_dollar_bang_path", 'macro_rules! m { ($h:tt) => { $h ![path = "../../../outside.rs"] }; }', [metaAttr]],
      ["r5_meta_dollar_doc", 'macro_rules! m { ($h:tt) => { $h [doc = "x"] pub fn f() {} }; }', [metaAttr]],
      [
        "r5_meta_dollar_cfg",
        'macro_rules! m { ($h:tt) => { $h [cfg_attr(all(), path = "inner.rs")] mod m; }; }',
        [metaAttr],
      ],
      ["r5_meta_dollar_meta", "macro_rules! m { ($h:tt, $a:meta) => { $h [$a] mod m; }; }", [metaAttr]],
      ["r5_meta_nested_arr", "macro_rules! m { ($a:tt) => { #[foo(arr[0]), $a] mod m; }; }", [metaAttr]],
      ["r5_meta_last_dollar", "macro_rules! m { () => { #[a $] }; }", [metaAttr]],
      ["r5_meta_unclosed_dollar", "#[unclosed $", [metaAttr]],
      ["r5_include_dollar", 'macro_rules! m { ($x:tt) => { include $x ("../../../outside.rs"); }; }', [namesInclude]],
      ["r5_raw_zero_hash_boundary", 'const S: &str = r"a"#[path = "../../../outside.rs"] mod m;', [outsidePath]],
      ["r5_doc_hash_dollar", "/// # # $inner", [metaAttr]],
      ["r5_doc_macro_hash_dollar", "/// macro_rules! m { ($inner:tt) => { # $inner mod m; }; }", [metaAttr]],
      ["r5_doc_bang_dollar", "/// #! $inner", [metaAttr]],
      ["r5_doc_cfg_args", "/// #[cfg_attr $args]", [metaAttr]],
      ["r5_doc_path_eq", '/// #[path $eq "../../../outside.rs"]', [metaAttr]],
      ["r5_doc_doc_eq", '/// #[doc $eq "x"]', [metaAttr]],
      ["r5_doc_dollar_path", '/// $h [path = "../../../outside.rs"]', [metaAttr]],
      ["r5_doc_dollar_bang_path", '/// $h ![path = "../../../outside.rs"]', [metaAttr]],
      ["r5_doc_dollar_doc", '/// $h [doc = "x"]', [metaAttr]],
      ["r5_doc_dollar_cfg", '/// $h [cfg_attr(all(), path = "x")]', [metaAttr]],
      ["r5_doc_dollar_meta", "/// $h [$m]", [metaAttr]],
      ["r5_doc_cfg_path_dollar", '/// #[cfg_attr(all(), path $eq "../../../outside.rs")]', [metaAttr, docPath]],
      ["r5_doc_include_dollar", '/// include $x ("../../../outside.rs")', [namesInclude]],
    ]);
  });

  test("#[path = ...] in a crate containing nested crates or with .. segments forces full; safe includes and leaf #[path] still narrow", async () => {
    const rootFiles = [
      "Cargo.lock",
      "Cargo.toml",
      "README.md",
      "crates/cli/Cargo.toml",
      "crates/cli/src/lib.rs",
      "crates/core/Cargo.toml",
      "crates/core/src/lib.rs",
      "lib.rs",
      "src/lib.rs",
    ];
    const rootPathModel = await affectedFor(ROOT_PACKAGE_METADATA, [{ path: "src/lib.rs", status: "M" }], {
      files: rootFiles,
      sources: {
        "lib.rs": 'mod crates { #[path = "cli/src/lib.rs"] mod stolen; }\n',
        "src/lib.rs": 'mod crates { #[path = "cli/src/lib.rs"] mod stolen; }\n',
      },
    });

    expect(rootPathModel.mode).toBe("full");
    expect(rootPathModel.forceFull?.triggers).toEqual([
      rustTrigger(
        'lib.rs uses #[path = "cli/src/lib.rs"] whose module-relative target this scan cannot resolve within crate app',
        "lib.rs",
      ),
      rustTrigger(
        'src/lib.rs uses #[path = "cli/src/lib.rs"] whose module-relative target this scan cannot resolve within crate app',
        "src/lib.rs",
      ),
    ]);

    const apiPathModel = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: [...WORKSPACE_FILES, "crates/api/macros.rs"],
      sources: { "crates/api/macros.rs": '#[path = "src/lib.rs"]\nmod stolen;\n' },
    });

    expect(apiPathModel.mode).toBe("full");
    expect(apiPathModel.forceFull?.triggers).toEqual([
      rustTrigger(
        'crates/api/macros.rs uses #[path = "src/lib.rs"] whose module-relative target this scan cannot resolve within crate api',
        "crates/api/macros.rs",
      ),
    ]);

    const dotDotModel = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: [...WORKSPACE_FILES, "crates/codegen/src/a/b/c.rs", "crates/core/src/a/b/mod.rs"],
      sources: {
        "crates/codegen/src/a/b/c.rs": '#[path = "../../core/src/lib.rs"]\nmod stolen;\n',
        "crates/core/src/a/b/mod.rs":
          '#[path = "../../../dir.rs"]\nmod m {\n  #[path = "../../api/src/lib.rs"]\n  mod stolen;\n}\n',
      },
    });

    expect(dotDotModel.mode).toBe("full");
    expect(dotDotModel.forceFull?.triggers).toEqual([
      rustTrigger(
        'crates/codegen/src/a/b/c.rs uses #[path = "../../core/src/lib.rs"] whose module-relative target this scan cannot resolve within crate codegen',
        "crates/codegen/src/a/b/c.rs",
      ),
      rustTrigger(
        'crates/core/src/a/b/mod.rs uses #[path = "../../../dir.rs"] whose module-relative target this scan cannot resolve within crate core',
        "crates/core/src/a/b/mod.rs",
      ),
      rustTrigger(
        'crates/core/src/a/b/mod.rs uses #[path = "../../api/src/lib.rs"] whose module-relative target this scan cannot resolve within crate core',
        "crates/core/src/a/b/mod.rs",
      ),
    ]);

    const rootIncludeModel = await affectedFor(ROOT_PACKAGE_METADATA, [{ path: "src/lib.rs", status: "M" }], {
      files: rootFiles,
      sources: {
        "src/lib.rs": 'pub const R: &str = include_str!("../README.md");\ninclude!("inner.rs");\n',
      },
    });

    expectNarrowedTo(rootIncludeModel, ["rust:app", "rust:cli"]);

    const singleRootMeta = JSON.parse(ROOT_PACKAGE_METADATA) as {
      packages: { id: string; name: string }[];
      workspace_members: string[];
      resolve: { nodes: { id: string; dependencies: string[]; deps: unknown[]; features: string[] }[] };
    };
    const appPkg = singleRootMeta.packages.find((pkg) => pkg.name === "app") as { id: string; name: string };
    singleRootMeta.packages = [appPkg];
    singleRootMeta.workspace_members = [appPkg.id];
    singleRootMeta.resolve.nodes = [{ id: appPkg.id, dependencies: [], deps: [], features: [] }];
    const singleRootModel = await affectedFor(JSON.stringify(singleRootMeta), [{ path: "src/lib.rs", status: "M" }], {
      files: ["Cargo.lock", "Cargo.toml", "src/lib.rs"],
      sources: { "src/lib.rs": '#[path = "inner.rs"]\nmod inner;\n' },
    });

    expectNarrowedTo(singleRootModel, ["rust:app"]);
  });

  test("doc unescaping, Unicode hidden lines, split dollar/bracket docs, nested cfg_attr, macro repetitions, and standalone # force full", async () => {
    const namesInclude = "names include outside an include call this scan can read";
    const namesIncludeStr = "names include_str outside an include call this scan can read";
    const docPath = "names a path attribute in documentation that this scan does not read";
    const metaAttr = "builds an attribute from a macro metavariable that this scan cannot read";
    const useInclude = "imports include with a use declaration, which can rename it beyond this textual scan";
    await expectCoreBatch([
      ["r6_use_attr_esc_q", '/// use core::{ #[cfg_attr(any(), doc = "a\\"]b")] include as load };', [useInclude]],
      ["r6_use_attr_bs_q", '/// use core::{ #[cfg_attr(any(), doc = "a\\\\]b")] include as load };', [useInclude]],
      ["r6_use_attr_suf_q", '/// use core::{ #[cfg_attr(any(), foo("a"r"b\\"]"))] include as load };', [useInclude]],
      ["r6_use_attr_char", "/// use core::{ #[cfg_attr(any(), foo(']'))] include as load };", [useInclude]],
      ["r6_use_attr_raw1", '/// use core::{ #[cfg_attr(any(), doc = r#"a" ] b"#)] include as load };', [useInclude]],
      [
        "r6_use_attr_raw2",
        '/// use core::{ #[cfg_attr(any(), doc = r##"a "# ] b"##)] include as load };',
        [metaAttr, useInclude],
      ],
      ["r6_use_attr_braw", '/// use core::{ #[cfg_attr(any(), doc = br#"a" ] b"#)] include as load };', [useInclude]],
      ["r6_use_attr_raw_id1", '/// use core::{ #[cfg_attr(any(), foo(r#r"a\\"]"))] include as load };', [useInclude]],
      ["r6_use_attr_raw_id2", '/// use core::{ #[cfg_attr(any(), foo(r#ar"a\\"]"))] include as load };', [useInclude]],
      ["r6_use_attr_bar_q", '/// use core::{ #[cfg_attr(any(), foo(bar"a\\"]"))] include as load };', [useInclude]],
      [
        "r6_use_attr_two_raw",
        '/// use core::{ #[cfg_attr(any(), doc = r#"a"#)] include as load };\n/// r#"b"#',
        [useInclude],
      ],
      [
        "r6_use_attr_raw_suf",
        '/// use core::{ #[cfg_attr(any(), foo(r#"a"#r"b\\"]"))] include as load };',
        [useInclude],
      ],
      [
        "r6_merge_two_inner",
        '/// lead\n#[allow(unused) /** include */ /** !("../../../outside.rs") */ ]\npub fn f() {}',
        [namesInclude],
      ],
      [
        "r6_merge_inner_sep",
        '/// include\n#[a(/** first */ foo /** include_str!("../../../outside.txt") */)]\n/// !("../../../outside.rs")\npub fn f() {}',
        [namesInclude, namesIncludeStr],
      ],
      [
        "r6_f1_double_hash_use",
        '/// ```rust\n/// use core::{\n/// ##[cfg(all())]\n/// include as load\n/// };\n/// load!("../../../outside.rs");\n/// ```\npub fn f() {}',
        [useInclude],
      ],
      ["r6_f1_double_hash_path", '/// ##[path = "../../../outside.rs"]\n/// mod m;', [docPath]],
      [
        "r6_f1_nbsp_before_hash",
        '#[doc = "```rust\\n\\u{00A0}# include\\n\\u{00A0}# !(\\"../../../outside.rs\\");\\n```"]\npub fn f() {}',
        [namesInclude],
      ],
      ["r6_f1_hash_nbsp", '/// include\n/// #\u00A0\n/// !("../../../outside.rs");', [namesInclude]],
      ["r6_f1_nel_hash", '/// \u0085# include\n/// #\u0085\n/// !("../../../outside.rs");', [namesInclude]],
      [
        "r6_f2_split_dollar_path",
        '#[cfg_attr(all(), doc = "$h")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "[path = \\"../../../outside.rs\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r6_f2_split_dollar_meta",
        '#[cfg_attr(all(), doc = "$h")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "[$a]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r6_f2_split_dollar_cfg",
        '#[cfg_attr(all(), doc = "$h")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "[cfg_attr(all(), path = \\"x\\")]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r6_f2_split_dollar_bang",
        '#[cfg_attr(all(), doc = "$h")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "![path = \\"../../../outside.rs\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r6_f3_nested_cfg_in_path",
        'emit!(#[path = "inner.rs", #[cfg_attr(all(), doc = "include")] #[cfg_attr(any(), doc = "y")] #[cfg_attr(all(), doc = "!(\\"../../../outside.rs\\")")] pub fn f() {} ]);',
        [namesInclude],
      ],
      [
        "r6_f3_nested_rcfg_in_path",
        'emit!(#[path = "inner.rs", #[r#cfg_attr(all(), doc = "include")] #[r#cfg_attr(any(), doc = "y")] #[r#cfg_attr(all(), doc = "!(\\"../../../outside.rs\\")")] pub fn f() {} ]);',
        [namesInclude],
      ],
      [
        "r6_f4_code_rep_star",
        'macro_rules! m { ($($h:tt)*) => { $($h)* [path = "../../../outside.rs"] mod x; }; }',
        [metaAttr],
      ],
      [
        "r6_f4_code_rep_nodollar",
        'macro_rules! m { () => { $(x)* [path = "../../../outside.rs"] mod x; }; }',
        [metaAttr],
      ],
      [
        "r6_f4_code_rep_plus",
        'macro_rules! m { ($($h:tt)+) => { $($h)+ [path = "../../../outside.rs"] mod x; }; }',
        [metaAttr],
      ],
      [
        "r6_f4_code_rep_opt",
        'macro_rules! m { ($($h:tt)?) => { $($h)? [path = "../../../outside.rs"] mod x; }; }',
        [metaAttr],
      ],
      [
        "r6_f4_code_rep_sep",
        'macro_rules! m { ($($h:tt),*) => { $($h),* [path = "../../../outside.rs"] mod x; }; }',
        [metaAttr],
      ],
      [
        "r6_f4_code_rep_bang",
        'macro_rules! m { ($($h:tt)*) => { $($h)* ![path = "../../../outside.rs"] }; }',
        [metaAttr],
      ],
      ["r6_f4_code_hash_paren", "load!(#);", [metaAttr]],
      ["r6_f4_code_hash_bang", "load!(#!);", [metaAttr]],
      ["r6_f4_code_hash_comma", 'load!(#, [path = "../../../outside.rs"]);', [metaAttr]],
      ["r6_f4_code_hash_brace", "load!{#};", [metaAttr]],
      ["r6_f4_code_hash_bracket", "load![#];", [metaAttr]],
      ["r6_f4_code_hash_semi", 'load!(#; [path = "../../../outside.rs"]);', [metaAttr]],
      ["r6_f4_doc_rep_star", '/// $($h:tt)* [path = "../../../outside.rs"]', [metaAttr]],
      ["r6_f4_doc_rep_nodollar", '/// $(x)* [path = "../../../outside.rs"]', [metaAttr]],
      ["r6_f4_doc_rep_plus", '/// $($h:tt)+ [path = "../../../outside.rs"]', [metaAttr]],
      ["r6_f4_doc_rep_opt", '/// $($h:tt)? [path = "../../../outside.rs"]', [metaAttr]],
      ["r6_f4_doc_rep_sep", '/// $($h:tt),* [path = "../../../outside.rs"]', [metaAttr]],
      ["r6_f4_doc_rep_bang", '/// $($h:tt)* ![path = "../../../outside.rs"]', [metaAttr]],
      ["r6_f4_doc_hash_paren", "/// load!(#)", [metaAttr]],
      ["r6_f4_doc_hash_bang", "/// load!(#!)", [metaAttr]],
      ["r6_f4_doc_hash_comma", '/// load!(#, [path = "../../../outside.rs"])', [metaAttr]],
      ["r6_f4_doc_hash_brace", "/// load!{#}", [metaAttr]],
      ["r6_f4_doc_hash_semi", '/// load!(#; [path = "../../../outside.rs"])', [metaAttr]],
      ["r6_f4_doc_hash_col0", '#[doc = "#)"]', [metaAttr]],
      ["r6_f4_doc_hash_after_q", '/// "quote"\n/// load!(#)', [metaAttr]],
    ]);
  });

  test("benign double-hash headings, dollar/bracket prose, unconditional docs, and non-attr repetitions still narrow", async () => {
    const clean = [
      "/// ## Heading",
      "pub fn heading() {}",
      '#[cfg_attr(unix, doc = "Costs $10", doc = "arr[0]")]',
      "pub fn benign_price() {}",
      '#[doc = "r#\\"x\\"#)"]',
      "pub fn benign_raw_close_col0() {}",
      '#[doc = "include"]',
      '#[doc = "x"]',
      '#[doc = "!"]',
      "pub fn benign_uncond_doc() {}",
      '#[path = "inner.rs", foo(cfg_attr), #[doc = "include"] #[doc = "x"] #[doc = "!"]]',
      "mod benign_cfg_ident;",
      "macro_rules! ok_rep_idx { ($($x:expr)*) => { $($x)* [0] }; }",
      "macro_rules! ok_dollar_nonrep { ($b:tt) => { foo!($(a) b $b); }; }",
      "/// $($x:expr)* [0]",
      "/// $(a) b $b",
      "/// use #[/* use #[foo // */ ] ;",
      "/// include",
      "pub fn benign_use_nested_bound() {}",
      '/// use core::{ #[foo(r#"unclosed)] include as load };',
      "",
    ].join("\n");

    expectCoreClosure(await coreWith(clean));
  });

  test("raw-string and unclosed-attribute caches keep repeated use-attribute scans linear", async () => {
    const files = [
      ...WORKSPACE_FILES,
      "crates/core/src/adv_r6_raw_cache.rs",
      "crates/core/src/adv_r6_unclosed_cache.rs",
    ];
    const { host } = responderHost([
      [(call) => call.args[0] === "--version", { stdout: `${CARGO_VERSION_TEXT}\n` }],
      [() => true, { stdout: CORE_API_CLI_METADATA }],
    ]);
    const config = affectedTestConfig();
    const rawCacheRepeats = rustWorkloadSize(400, 120);
    const rawCacheQuotes = rustWorkloadSize(24000, 3000);
    const unclosedCacheRepeats = rustWorkloadSize(350, 120);
    const unclosedCacheTail = rustWorkloadSize(14000, 3000);
    const diff = workspaceDiff([{ path: "crates/core/src/lib.rs", status: "M" }], {
      files,
      sources: {
        "crates/core/src/adv_r6_raw_cache.rs": `/// ${'use #[r#" '.repeat(rawCacheRepeats)}${' "# x ]'.repeat(rawCacheRepeats)}${' "'.repeat(rawCacheQuotes)}`,
        "crates/core/src/adv_r6_unclosed_cache.rs": `/// ${"use #[".repeat(unclosedCacheRepeats)}${" a".repeat(unclosedCacheTail)}`,
      },
    });
    const started = process.cpuUsage();
    const model = await evaluateChangeModel({
      root: WORKSPACE_ROOT,
      config: { ...config, gates: { ...config.gates, ...CARGO_GATES } },
      diff,
      host,
      env: {},
    });
    const elapsedMs = cpuElapsedMs(started);

    expect(elapsedMs).toBeLessThan(rustTimingBudgetMs(3000));
    expectCoreClosure(model);
  });

  test("adversarial nested use attributes, comments, raw strings, quoted strings, and deep attribute doc nesting scan in linear time", async () => {
    const files = [
      ...WORKSPACE_FILES,
      "crates/core/src/adv_r6_nested_line.rs",
      "crates/core/src/adv_r6_nested_raw.rs",
      "crates/core/src/adv_r6_unclosed_blk.rs",
      "crates/core/src/adv_r6_balanced_blk.rs",
      "crates/core/src/adv_r6_line_cmt.rs",
      "crates/core/src/adv_r6_raw_str.rs",
      "crates/core/src/adv_r6_quoted_str.rs",
      "crates/core/src/adv_r6_merge_nest.rs",
    ];
    const unclosedBlk = rustWorkloadSize(8000, 400);
    const balancedBlk = rustWorkloadSize(4000, 400);
    const lineCmt = rustWorkloadSize(4000, 400);
    const rawStr = rustWorkloadSize(4000, 3100);
    const quotedStr = rustWorkloadSize(4000, 3700);
    const mergeNest = rustWorkloadSize(8000, 400);
    const started = process.cpuUsage();
    const model = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files,
      sources: {
        "crates/core/src/adv_r6_nested_line.rs": `/// ${"use #[/* use #[// */ ] ".repeat(30)}`,
        "crates/core/src/adv_r6_nested_raw.rs": `/// ${'use #[/* use #[r#" */ ] '.repeat(30)} "# x ]`,
        "crates/core/src/adv_r6_unclosed_blk.rs": `/// ${"use #[/* ".repeat(unclosedBlk)}`,
        "crates/core/src/adv_r6_balanced_blk.rs": `/// ${"use #[/* ".repeat(balancedBlk)}${" */]".repeat(balancedBlk)}`,
        "crates/core/src/adv_r6_line_cmt.rs": `/// ${"use #[// ".repeat(lineCmt)}`,
        "crates/core/src/adv_r6_raw_str.rs": `/// ${'use #[r#" '.repeat(rawStr)}${' "# x ]'.repeat(rawStr)}`,
        "crates/core/src/adv_r6_quoted_str.rs": `/// ${'use #[" '.repeat(quotedStr)}${' "]'.repeat(quotedStr)}`,
        "crates/core/src/adv_r6_merge_nest.rs": `/// x\n${"#[a(/** b */ ".repeat(mergeNest)}${")]".repeat(mergeNest)}`,
      },
    });
    const elapsedMs = cpuElapsedMs(started);

    expect(elapsedMs).toBeLessThan(rustTimingBudgetMs(4000));
    expectCoreClosure(model);
  });

  test("cross-crate #[macro_export] #[path = ...] into a dependent crate with nested crates forces full; unrelated or leaf dependents narrow", async () => {
    type RootMeta = {
      workspace_root: string;
      workspace_members: string[];
      packages: { id: string; name: string; targets: { src_path: string }[] }[];
      resolve: {
        nodes: {
          id: string;
          dependencies: string[];
          deps: { name: string; pkg: string; dep_kinds: unknown[] }[];
          features: string[];
        }[];
      };
    };
    const rootFiles = [
      "Cargo.lock",
      "Cargo.toml",
      "crates/cli/Cargo.toml",
      "crates/cli/src/lib.rs",
      "crates/core/Cargo.toml",
      "crates/core/src/lib.rs",
      "lib.rs",
    ];
    const stealMacro = '#[macro_export]\nmacro_rules! steal { () => { #[path = "cli/src/lib.rs"] mod stolen; }; }\n';

    const directMeta = JSON.parse(ROOT_PACKAGE_METADATA) as RootMeta;
    const appPkg = directMeta.packages.find((pkg) => pkg.name === "app") as RootMeta["packages"][number];
    const corePkg = directMeta.packages.find((pkg) => pkg.name === "core") as RootMeta["packages"][number];
    const cliPkg = directMeta.packages.find((pkg) => pkg.name === "cli") as RootMeta["packages"][number];
    appPkg.targets[0].src_path = `${directMeta.workspace_root}/lib.rs`;
    directMeta.resolve.nodes = [
      {
        id: appPkg.id,
        dependencies: [corePkg.id],
        deps: [{ name: "core", pkg: corePkg.id, dep_kinds: [{ kind: null, target: null }] }],
        features: [],
      },
      { id: cliPkg.id, dependencies: [], deps: [], features: [] },
      { id: corePkg.id, dependencies: [], deps: [], features: [] },
    ];
    const directModel = await affectedFor(
      JSON.stringify(directMeta),
      [{ path: "crates/cli/src/lib.rs", status: "M" }],
      {
        files: rootFiles,
        sources: {
          "crates/core/src/lib.rs": stealMacro,
          "lib.rs": "mod crates { core::steal!(); }\n",
        },
      },
    );
    expect(directModel.mode).toBe("full");
    expect(directModel.forceFull?.triggers).toEqual([
      rustTrigger(
        'crates/core/src/lib.rs uses #[path = "cli/src/lib.rs"] whose module-relative target this scan cannot resolve within crate core',
        "crates/core/src/lib.rs",
      ),
    ]);

    const transitiveMeta = JSON.parse(JSON.stringify(directMeta)) as RootMeta;
    transitiveMeta.resolve.nodes = [
      {
        id: appPkg.id,
        dependencies: [cliPkg.id],
        deps: [{ name: "cli", pkg: cliPkg.id, dep_kinds: [{ kind: null, target: null }] }],
        features: [],
      },
      {
        id: cliPkg.id,
        dependencies: [corePkg.id],
        deps: [{ name: "core", pkg: corePkg.id, dep_kinds: [{ kind: null, target: null }] }],
        features: [],
      },
      { id: corePkg.id, dependencies: [], deps: [], features: [] },
    ];
    const transitiveModel = await affectedFor(
      JSON.stringify(transitiveMeta),
      [{ path: "crates/cli/src/lib.rs", status: "M" }],
      {
        files: [...rootFiles, "crates/core/src/helper.rs"],
        sources: {
          "crates/core/src/lib.rs": "#[r#macro_export]\nmacro_rules! m { () => {}; }\n",
          "crates/core/src/helper.rs": '#[path = "cli/src/lib.rs"]\nmod stolen;\n',
        },
      },
    );
    expect(transitiveModel.mode).toBe("full");
    expect(transitiveModel.forceFull?.triggers).toEqual([
      rustTrigger(
        'crates/core/src/helper.rs uses #[path = "cli/src/lib.rs"] whose module-relative target this scan cannot resolve within crate core',
        "crates/core/src/helper.rs",
      ),
    ]);

    const unrelatedModel = await affectedFor(ROOT_PACKAGE_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: [...rootFiles, "src/lib.rs"],
      sources: { "crates/core/src/lib.rs": stealMacro },
    });
    expectNarrowedTo(unrelatedModel, ["rust:core"]);

    const flatMeta = JSON.parse(CORE_API_CLI_METADATA) as RootMeta;
    const macrosId = flatMeta.packages.find((pkg) => pkg.name === "api-macros")?.id;
    flatMeta.packages = flatMeta.packages.filter((pkg) => pkg.id !== macrosId);
    flatMeta.workspace_members = flatMeta.workspace_members.filter((id) => id !== macrosId);
    flatMeta.resolve.nodes = flatMeta.resolve.nodes
      .filter((node) => node.id !== macrosId)
      .map((node) => ({
        ...node,
        dependencies: node.dependencies.filter((id) => id !== macrosId),
        deps: node.deps.filter((dep) => dep.pkg !== macrosId),
      }));
    const flatModel = await affectedFor(JSON.stringify(flatMeta), [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: WORKSPACE_FILES.filter((file) => !file.startsWith("crates/api/macros/")),
      sources: { "crates/core/src/lib.rs": stealMacro },
    });
    expectCoreClosure(flatModel);
  });

  test("pre-2021 Rust edition on a local package or target forces full while editions 2021 and 2024 narrow", async () => {
    type EditionMeta = {
      packages: { name: string; edition?: string; targets: { edition?: string }[] }[];
    };
    const withEdition = (pkgEdition: string, targetEdition?: string) => {
      const meta = JSON.parse(CORE_API_CLI_METADATA) as EditionMeta;
      const core = meta.packages.find((pkg) => pkg.name === "core") as EditionMeta["packages"][number];
      core.edition = pkgEdition;
      if (targetEdition === undefined) delete core.targets[0].edition;
      else core.targets[0].edition = targetEdition;
      return JSON.stringify(meta);
    };

    const pkg2018 = await affectedFor(withEdition("2018"), [{ path: "crates/core/src/lib.rs", status: "M" }]);
    expect(pkg2018.mode).toBe("full");
    expect(pkg2018.forceFull?.triggers).toEqual([
      rustTrigger(
        "crate core builds its lib target core under Rust edition 2018, which this 2021+ scan does not lex",
        "crates/core/src/lib.rs",
      ),
    ]);

    const target2015 = await affectedFor(withEdition("2021", "2015"), [
      { path: "crates/core/src/lib.rs", status: "M" },
    ]);
    expect(target2015.mode).toBe("full");
    expect(target2015.forceFull?.triggers).toEqual([
      rustTrigger(
        "crate core builds its lib target core under Rust edition 2015, which this 2021+ scan does not lex",
        "crates/core/src/lib.rs",
      ),
    ]);

    expectCoreClosure(await affectedFor(withEdition("2021"), [{ path: "crates/core/src/lib.rs", status: "M" }]));
    expectCoreClosure(
      await affectedFor(withEdition("2024", "2024"), [{ path: "crates/core/src/lib.rs", status: "M" }]),
    );
  });

  test("Round-7 hardening catches automaton use-imports, nested attr bounds, macro assembly forms, and 3-way/4-way conditional doc splits", async () => {
    const outsidePath = 'reads "../../../outside.rs", which is not a literal path inside crate core';
    const namesInclude = "names include outside an include call this scan can read";
    const namesIncludeStr = "names include_str outside an include call this scan can read";
    const metaAttr = "builds an attribute from a macro metavariable that this scan cannot read";
    const useInclude = "imports include with a use declaration, which can rename it beyond this textual scan";
    await expectCoreBatch([
      [
        "r7_use_quote_fence",
        '/// We use #["quote\n/// ```rust\n/// use core::{ #[cfg_attr(any(), doc = "]")] include as load };\n/// ```',
        [useInclude],
      ],
      [
        "r7_use_blk_fence",
        '/// We use #[/* open\n/// ```rust\n/// use core::{ #[cfg_attr(any(), doc = "]")] include as load };\n/// ```',
        [useInclude],
      ],
      [
        "r7_use_raw_fence",
        '/// We use #[r#"open\n/// ```rust\n/// use core::{ #[cfg_attr(any(), doc = "]")] include as load };\n/// ```',
        [useInclude],
      ],
      ["r7_use_mode_bits", '/// use foo #[// use core::#[foo("\n/// ] // ")]\n/// include', [useInclude]],
      ["r7_use_nested_line_hit", "/// use #[/* use #[use // */ ] ;\n/// include", [useInclude]],
      ["r7_use_known_nested_close", "/// use #[// use core::{ #[ [ //\n/// ] a ] include as load };", [useInclude]],
      [
        "r7_use_known_nested_eof",
        "/// use #[// use #[ [//\n/// unclosed\n/// use core::include as load;",
        [useInclude],
      ],
      ["r7_use_raw_empty", '/// use core::{ #[cfg_attr(any(), doc = r#""#)] include as load };', [useInclude]],
      [
        "r7_use_raw_more_hashes",
        '/// use core::{ #[cfg_attr(any(), foo(r#"a"##r"\\" , "]"))] include as load };',
        [useInclude],
      ],
      [
        "r7_use_raw_prior_match",
        '/// r#"ok"#\n/// use core::{ #[cfg_attr(any(), doc = r#"a" ] b"#)] include as load };',
        [useInclude],
      ],
      [
        "r7_use_raw_right_child",
        '/// "a" "b" "c" use core::{ #[cfg_attr(any(), doc = r##"x "# ] y"##)] include as load }; "d"',
        [metaAttr, useInclude],
      ],
      [
        "r7_nested_doc_merge",
        'emit!(#[path = "inner.rs", /// include\n#[doc = "!(\\"../../../outside.rs\\")"] pub fn f() {}]);',
        [namesInclude],
      ],
      [
        "r7_nested_cfg_in_doc",
        'emit!(#[doc = "a", #[cfg_attr(all(), doc = "include")] #[cfg_attr(any(), doc = "x")] #[cfg_attr(all(), doc = "!(\\"../../../outside.rs\\")")] pub fn f() {}]);',
        [namesInclude],
      ],
      [
        "r7_nested_attr_before_doc",
        '#[cfg_attr(all(), foo(#[bar]), doc = "include_str!(\\"../../../outside.txt\\")")]\npub fn f() {}',
        [namesIncludeStr],
      ],
      [
        "r7_nested_attr_before_path",
        '#[cfg_attr(all(), foo(#[bar]), path = "../../../outside.rs")]\nmod m;',
        [outsidePath],
      ],
      [
        "r7_code_rep_arrow",
        'macro_rules! m { ($($h:tt)=>* @) => { $($h)=>* [path = "../../../outside.rs"] mod x; }; }',
        [metaAttr],
      ],
      [
        "r7_code_rep_colons",
        'macro_rules! m { ($($h:tt)::+) => { $($h)::+ [path = "../../../outside.rs"] mod x; }; }',
        [metaAttr],
      ],
      [
        "r7_code_rep_range_eq",
        'macro_rules! m { ($($h:tt)..=*) => { $($h)..=* [path = "../../../outside.rs"] mod x; }; }',
        [metaAttr],
      ],
      [
        "r7_code_rep_ident_sep",
        'macro_rules! m { ($($h:tt) sep *) => { $($h) sep * [path = "../../../outside.rs"] mod x; }; }',
        [metaAttr],
      ],
      ["r7_code_adj_meta", "macro_rules! m { ($h:tt @ $b:tt) => { $h $b }; }", [metaAttr]],
      ["r7_code_adj_bang_meta", "macro_rules! m { ($h:tt, $b:tt) => { $h !$b }; }", [metaAttr]],
      ["r7_code_rep_adj_meta", "macro_rules! m { ($($h:tt)*, $b:tt) => { $($h)* $b }; }", [metaAttr]],
      ["r7_code_meta_adj_rep", "macro_rules! m { ($h:tt, $($b:tt)*) => { $h $($b)* }; }", [metaAttr]],
      ["r7_code_hash_at", 'ext::m!(# @ [path = "../../../outside.rs"]);', [metaAttr]],
      ["r7_code_hash_ident", 'ext::m!(# tag [path = "../../../outside.rs"]);', [metaAttr]],
      ["r7_code_hash_bang_at", 'ext::m!(#! @ [path = "../../../outside.rs"]);', [metaAttr]],
      ["r7_doc_rep_arrow", "/// $($h:tt)=>* $b", [metaAttr]],
      ["r7_doc_rep_range_eq", "/// $($h:tt)..=* $b", [metaAttr]],
      ["r7_doc_rep_ident_sep", "/// $($h:tt) sep * $b", [metaAttr]],
      ["r7_doc_adj_meta", "/// $h $b", [metaAttr]],
      ["r7_doc_adj_bang_meta", "/// $h !$b", [metaAttr]],
      ["r7_doc_rep_adj_meta", "/// $($h:tt)* $b", [metaAttr]],
      ["r7_doc_rep_adj_bang", "/// $($h:tt)* !$b", [metaAttr]],
      ["r7_doc_hash_rbracket", "/// m!([#])", [metaAttr]],
      ["r7_doc_empty_str_hash", '/// m!(""#, [path = "../../../outside.rs"])', [metaAttr]],
      ["r7_doc_empty_str_hash_col0", '#[doc = "\\"\\"#)"]', [metaAttr]],
      ["r7_doc_dollar_after_bracket", '/// [path = "../../../outside.rs"] $h', [metaAttr]],
      ["r7_doc_ext_hash_at_bracket", '/// ext::m!(# @ [path = "../../../outside.rs"]);', [metaAttr]],
      [
        "r7_cond_dollar_br_path",
        '#[cfg_attr(all(), doc = "$h [")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "path = \\"../../../outside.rs\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r7_cond_dollar_br_doc",
        '#[cfg_attr(all(), doc = "$h [")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "doc = \\"x\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r7_use_resolve_stamp",
        '/// use a #[/*\n/// use foo #[// use core::#[foo("\n/// ] // ")] #[//\n/// */ ] include',
        [useInclude],
      ],
      ["r7_doc_unclosed_paren_in_attr", "#[doc = foo(a]", ["computes doc from foo(a, which this scan does not read"]],
      ["r7_doc_detached_at_idx1", '/// a [path = "../../../outside.rs"] # @', [metaAttr]],
      [
        "r7_cond_dollar_br_cfg",
        '#[cfg_attr(all(), doc = "$h [")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "cfg_attr(all(), allow(unused))]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r7_cond_dollar_br_dollar",
        '#[cfg_attr(all(), doc = "$h [")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "$a]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r7_cond_dollar_br_head_eq",
        '#[cfg_attr(all(), doc = "$h [path")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "= \\"../../../outside.rs\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r7_cond_dollar_br_doc_eq",
        '#[cfg_attr(all(), doc = "$h [doc")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "= \\"x\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r7_cond_dollar_br_cfg_lp",
        '#[cfg_attr(all(), doc = "$h [cfg_attr")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "(all(), allow(unused))]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r7_cond_four_way_path",
        '#[cfg_attr(all(), doc = "$h")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "[")]\n#[cfg_attr(any(), doc = "y")]\n#[cfg_attr(all(), doc = "path")]\n#[cfg_attr(any(), doc = "z")]\n#[cfg_attr(all(), doc = "= \\"../../../outside.rs\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r7_cond_three_way_br_head",
        '#[cfg_attr(all(), doc = "$h")]\n#[cfg_attr(all(), doc = "[path")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "= \\"../../../outside.rs\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r7_cond_trailing_hash",
        '#[cfg_attr(all(), doc = "m!(#")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = ");")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r7_cond_trailing_hash_bang",
        '#[cfg_attr(all(), doc = "m!(#!")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "/* c */ )")]\npub fn f() {}',
        [metaAttr],
      ],
    ]);
  });

  test("Round-7 benign repetition boundaries, raw string closes, heading attributes, and ordered conditional prose still narrow", async () => {
    const clean = [
      "macro_rules! ok_four_punct { ($b:tt) => { foo!($(a) ....* $b); }; }",
      "macro_rules! ok_ident_punct_rep { ($b:tt) => { foo!($(a) b = * $b); }; }",
      "macro_rules! ok_raw_ident_punct_rep { ($b:tt) => { foo!($(a) r#foo = * $b); }; }",
      "macro_rules! ok_delim_punct_rep { ($b:tt) => { foo!($(a) ( = * $b)); }; }",
      "macro_rules! ok_punct_ident_rep { ($b:tt) => { foo!($(a) = b * $b); }; }",
      '/// let s = r#"foo"#;',
      '/// let e = r#""#;',
      '/// #[doc = "ok"]',
      "pub fn ok_raw_doc_attr() {}",
      "/// ## Heading",
      '/// #[cfg_attr(feature = "serde", derive(Serialize))]',
      "pub struct OkHeadingCfg;",
      "/// Costs $10 $20",
      "pub fn ok_two_prices() {}",
      '#[cfg_attr(unix, doc = "Costs $10", doc = "arr[0]", doc = "let x = 1;")]',
      "pub fn ok_cond_price_arr_eq() {}",
      '#[cfg_attr(unix, doc = "#[allow(unused)]", doc = "fn f() {}")]',
      "pub fn ok_cond_allow_fn() {}",
      '#[cfg_attr(unix, doc = "#[allow(unused)]", doc = ")")]',
      "pub fn ok_cond_allow_rparen() {}",
      '#[cfg_attr(unix, doc = "let s = r#\\"foo\\"#", doc = ";")]',
      "pub fn ok_cond_raw_close_semi() {}",
      '#[cfg_attr(unix, doc = "[ a $h", doc = "path = 1")]',
      "pub fn ok_cond_br_before_dollar() {}",
      '#[cfg_attr(unix, doc = "$h", doc = "path [", doc = "= 1")]',
      "pub fn ok_cond_head_before_br() {}",
      '#[cfg_attr(unix, doc = "$h [", doc = "x = path")]',
      "pub fn ok_cond_eq_before_path() {}",
      '#[cfg_attr(unix, doc = "$h [", doc = "x = doc")]',
      "pub fn ok_cond_eq_before_doc() {}",
      '#[cfg_attr(unix, doc = "$h [", doc = "foo(cfg_attr)")]',
      "pub fn ok_cond_lparen_before_cfg() {}",
      '#[path = "inner.rs", doc = "include"]',
      '#[doc = "x"]',
      '#[doc = "!"]',
      "mod ok_non_cfg_doc;",
      "/// [0]",
      "pub fn ok_nonattr_bracket_no_hash() {}",
      '#[cfg_attr(unix, doc = "Costs $10", doc = "arr[0]", doc = "mid", doc = "let x = 1;")]',
      "pub fn ok_cond_price_arr_mid_eq() {}",
      '#[cfg_attr(unix, doc = "$h [path", doc = "foo")]',
      "pub fn ok_cond_dollar_br_head_no_op() {}",
      '#[doc = "a", #[allow(path = "../../../ignored.rs")]]',
      "pub fn ok_inert_nested_attr() {}",
      "",
    ].join("\n");

    expectCoreClosure(await coreWith(clean));
  });

  test("Round-8 hardening catches nested macro_rules!, detached hash/dollar brackets, literal/lifetime repetition seps, exact raw close hashes, and reversed conditional splits", async () => {
    const metaAttr = "builds an attribute from a macro metavariable that this scan cannot read";
    const expr120 = "a".repeat(120);
    const expr121 = "b".repeat(121);
    const expr125 = "c".repeat(125);
    const expr126 = "d".repeat(126);
    await expectCoreBatch([
      [
        "r8_bound_exact_120",
        `#[path = ${expr120}]`,
        [`reads ${expr120}, which is not a literal path inside crate core`],
      ],
      [
        "r8_bound_over_121",
        `#[path = ${expr121}]`,
        [`reads ${"b".repeat(120)}..., which is not a literal path inside crate core`],
      ],
      [
        "r8_bound_offset_short",
        `${" ".repeat(140)}#[path = foo(1)]`,
        ["reads foo(1, which is not a literal path inside crate core"],
      ],
      [
        "r8_bound_doc_over",
        `#[doc = ${expr125}]`,
        [`computes doc from ${"c".repeat(120)}..., which this scan does not read`],
      ],
      [
        "r8_bound_include_over",
        `include_str!(${expr126});`,
        [`reads ${"d".repeat(120)}..., which is not a literal path inside crate core`],
      ],
      [
        "r8_plain_lit_raw_prefix",
        'include_str!(r"inner.rs");',
        ['reads r"inner.rs", which is not a literal path inside crate core'],
      ],
      [
        "r8_plain_lit_suffix",
        'include_str!("inner.rs"suf);',
        ['reads "inner.rs"suf, which is not a literal path inside crate core'],
      ],
      [
        "r8_nested_macro_dollar",
        "macro_rules! make_loader { ($d:tt) => { macro_rules! loader { ($d h:tt, $d b:tt) => { $d h $d b }; } }; }\nmake_loader!($);",
        [metaAttr],
      ],
      [
        "r8_nested_macro_named",
        "macro_rules! make_loader { ($d:tt $name:ident) => { macro_rules! $name { ($d h:tt, $d b:tt) => { $d h $d b }; } }; }\nmake_loader!($ foo);",
        [metaAttr],
      ],
      ["r8_nested_macro_paren", "macro_rules! outer ( ($d:tt) => { macro_rules! inner { () => {}; } }; );", [metaAttr]],
      [
        "r8_nested_macro_bracket",
        "macro_rules! outer [ ($d:tt) => { macro_rules! inner { () => {}; } }; ];",
        [metaAttr],
      ],
      ["r8_nested_macro_unclosed", "macro_rules! outer { ($d:tt) => { macro_rules! inner { () => {}; } };", [metaAttr]],
      ["r8_nested_macro_raw_outer", "r#macro_rules! outer { () => { macro_rules! inner { () => {}; } }; }", [metaAttr]],
      ["r8_nested_macro_raw_inner", "macro_rules! outer { () => { r#macro_rules! inner { () => {}; } }; }", [metaAttr]],
      [
        "r8_doc_nested_macro_dollar",
        "/// macro_rules! make_doc { ($d:tt) => { macro_rules! loader { ($d h:tt, $d b:tt) => { $d h $d b }; } }; }\n/// make_doc!($);",
        [metaAttr],
      ],
      [
        "r8_doc_nested_macro_named",
        "/// macro_rules! make_loader { ($d:tt $n:ident) => { macro_rules! $n { ($d h:tt, $d b:tt) => { $d h $d b }; } }; }",
        [metaAttr],
      ],
      [
        "r8_doc_nested_macro_paren",
        "/// macro_rules! outer ( () => { macro_rules! inner { () => {}; } }; );",
        [metaAttr],
      ],
      [
        "r8_doc_nested_macro_bracket",
        "/// macro_rules! outer [ () => { macro_rules! inner { () => {}; } }; ];",
        [metaAttr],
      ],
      [
        "r8_doc_nested_macro_unclosed",
        "/// macro_rules! outer { () => { macro_rules! inner { () => {}; } };",
        [metaAttr],
      ],
      [
        "r8_doc_nested_macro_str_brace",
        '/// macro_rules! outer { ($d:tt) => { const S: &str = "}}"; /* } */ macro_rules! inner { () => {}; } }; }',
        [metaAttr],
      ],
      [
        "r8_doc_nested_macro_raw",
        "/// r#macro_rules! outer { () => { macro_rules! inner { () => {}; } }; }",
        [metaAttr],
      ],
      [
        "r8_doc_nested_macro_cmts",
        "/// macro_rules /* c */ ! /* c */ outer /* c */ { () => { macro_rules /* c */ ! inner { () => {}; } }; }",
        [metaAttr],
      ],
      ["r8_code_hash_paren_detached_path", 'ext::m!(# () [path = "../../../outside.rs"]);', [metaAttr]],
      ["r8_code_hash_bang_paren_detached", 'ext::m!(#! () [path = "../../../outside.rs"]);', [metaAttr]],
      ["r8_code_hash_paren_detached_doc", 'ext::m!(# () [doc = "x"]);', [metaAttr]],
      ["r8_code_hash_paren_detached_cfg", 'ext::m!(# () [cfg_attr(all(), path = "x")]);', [metaAttr]],
      ["r8_code_detached_before_hash_paren", 'ext::m!([path = "../../../outside.rs"] # ());', [metaAttr]],
      [
        "r8_code_dollar_detached_path",
        'macro_rules! m { ($x:expr) => { [path = "../../../outside.rs"] $x }; }',
        [metaAttr],
      ],
      ["r8_code_dollar_detached_doc", 'macro_rules! m { ($x:expr) => { $x; foo!([doc = "x"]); }; }', [metaAttr]],
      ["r8_code_rep_float", "macro_rules! m { ($($h:tt) 1.0 *, $b:tt) => { $($h) 1.0 * $b }; }", [metaAttr]],
      ["r8_code_rep_exp_plus", "macro_rules! m { ($($h:tt) 1e+5 *, $b:tt) => { $($h) 1e+5 * $b }; }", [metaAttr]],
      [
        "r8_code_rep_float_exp_minus",
        "macro_rules! m { ($($h:tt) 1.5e-3f64 *, $b:tt) => { $($h) 1.5e-3f64 * $b }; }",
        [metaAttr],
      ],
      ["r8_code_rep_exp_upper", "macro_rules! m { ($($h:tt) 1E+2 *, $b:tt) => { $($h) 1E+2 * $b }; }", [metaAttr]],
      ["r8_code_rep_dot_trail", "macro_rules! m { ($($h:tt) 1. *, $b:tt) => { $($h) 1. * $b }; }", [metaAttr]],
      ["r8_code_rep_bstr", 'macro_rules! m { ($($h:tt) b"x" *, $b:tt) => { $($h) b"x" * $b }; }', [metaAttr]],
      ["r8_code_rep_cstr", 'macro_rules! m { ($($h:tt) c"x" *, $b:tt) => { $($h) c"x" * $b }; }', [metaAttr]],
      ["r8_code_rep_bchar", "macro_rules! m { ($($h:tt) b'x' *, $b:tt) => { $($h) b'x' * $b }; }", [metaAttr]],
      ["r8_doc_rep_str", '/// $($h:tt) "a b" * $b', [metaAttr]],
      ["r8_doc_rep_str_nel", '/// $($h:tt) "a b"\u0085* $b', [metaAttr]],
      ["r8_doc_rep_str_adj", '/// $($h:tt)"a"*$b', [metaAttr]],
      ["r8_doc_rep_str_cmt", '/// $($h:tt) "a b" /* c */ * $b', [metaAttr]],
      ["r8_doc_rep_char", "/// $($h:tt) 'a' * $b", [metaAttr]],
      ["r8_doc_rep_lifetime", "/// $($h:tt) 'a * $b", [metaAttr]],
      ["r8_doc_rep_char_star", "/// $($h:tt) '*' * $b", [metaAttr]],
      ["r8_doc_rep_raw_hash", '/// $($h:tt) r#"a b"# * $b', [metaAttr]],
      ["r8_doc_rep_raw_zero", '/// $($h:tt) r"a b" * $b', [metaAttr]],
      ["r8_doc_rep_braw", '/// $($h:tt) br#"a b"# * $b', [metaAttr]],
      ["r8_doc_rep_bstr", '/// $($h:tt) b"a b" * $b', [metaAttr]],
      ["r8_doc_rep_cstr", '/// $($h:tt) c"a b" * $b', [metaAttr]],
      ["r8_doc_rep_bchar", "/// $($h:tt) b'x' * $b", [metaAttr]],
      ["r8_doc_rep_float", "/// $($h:tt) 1.0 * $b", [metaAttr]],
      ["r8_doc_rep_exp", "/// $($h:tt) 1e+5 * $b", [metaAttr]],
      ["r8_doc_rep_float_exp", "/// $($h:tt) 1.5e-3f64 * $b", [metaAttr]],
      ["r8_doc_rep_dot_trail", "/// $($h:tt) 1. * $b", [metaAttr]],
      ["r8_doc_str_hash_paren", '/// m!("a"#)', [metaAttr]],
      ["r8_doc_bare_qhash_col0", '#[doc = "\\"#)"]', [metaAttr]],
      ["r8_doc_raw_extra_hash", '/// m!(r#"foo"##)', [metaAttr]],
      ["r8_doc_raw_inner_opener", '/// let s = r#" r##" "#; m!("a"##)', [metaAttr]],
      ["r8_doc_nonraw_prefix_hash", '/// foo#"a"#)', [metaAttr]],
      [
        "r8_cond_hash_bang_boundary",
        '#[cfg_attr(all(), doc = "m!(#")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "! )")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r8_cond_hash_cmt_bang_boundary",
        '#[cfg_attr(all(), doc = "m!(#")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "/* c */ ! /* c */ )")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r8_cond_reversed_detached_path",
        '#[cfg_attr(all(), doc = "ext::m!([path")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "= \\"../../../outside.rs\\"] , # @);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r8_cond_reversed_detached_doc",
        '#[cfg_attr(all(), doc = "ext::m!([doc")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "= \\"x\\"] , # @);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r8_cond_reversed_detached_cfg",
        '#[cfg_attr(all(), doc = "ext::m!([cfg_attr")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "(all(), allow(unused))] , # @);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r8_cond_fwd_hash_detached",
        '#[cfg_attr(all(), doc = "ext::m!(#")]\n#[cfg_attr(any(), doc = "[allow(unused)]")]\n#[cfg_attr(all(), doc = "@ [doc = \\"x\\"]);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r8_cond_rev_detached_then_hash",
        '#[cfg_attr(all(), doc = "ext::m!([path = \\"../../../outside.rs\\"]")]\n#[cfg_attr(all(), doc = ", #")]\n#[cfg_attr(any(), doc = "[inline]")]\n#[cfg_attr(all(), doc = "@);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r8_cond_rev_three_way_hash",
        '#[cfg_attr(all(), doc = "ext::m!([path")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "= \\"../../../outside.rs\\"]")]\n#[cfg_attr(all(), doc = ", #")]\n#[cfg_attr(any(), doc = "[inline]")]\n#[cfg_attr(all(), doc = "@);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r8_cond_rev_three_way_cfg_hash",
        '#[cfg_attr(all(), doc = "ext::m!([cfg_attr")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "(all(), inline)]")]\n#[cfg_attr(all(), doc = ", #")]\n#[cfg_attr(any(), doc = "[inline]")]\n#[cfg_attr(all(), doc = "@);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r8_cond_fwd_three_way_hash",
        '#[cfg_attr(all(), doc = "ext::m!(#")]\n#[cfg_attr(any(), doc = "[allow(unused)]")]\n#[cfg_attr(all(), doc = "@ [doc")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "= \\"x\\"]);")]\npub fn f() {}',
        [metaAttr],
      ],
    ]);
  });

  test("Round-8 benign sibling macros, long in-crate literals, non-literal rep boundaries, multi-hash raw strings, and conditional prose still narrow", async () => {
    const longInCrate = `${"a".repeat(130)}.txt`;
    const clean = [
      `pub const LONG_OK: &str = include_str!("${longInCrate}");`,
      '#[path = "inner.rs"]',
      "mod attached_ok;",
      "macro_rules! sib_a { () => { { 1 } }; }",
      "macro_rules! sib_b ( () => {}; );",
      "macro_rules! sib_c [ () => {}; ];",
      "macro_rules! sib_d { ($x:expr) => { $x }; }",
      'macro_rules! ok_prefix_nonbc { ($b:tt) => { foo!($(a) a"x"* $b); }; }',
      'macro_rules! ok_prefix_space { ($b:tt) => { foo!($(a) b "x"* $b); }; }',
      "macro_rules! ok_prefix_adj_op { ($b:tt) => { foo!($(a) b=* $b); }; }",
      "macro_rules! ok_num_space_dot { ($b:tt) => { foo!($(a) 1 . 0 * $b); }; }",
      "macro_rules! ok_num_dot_space { ($b:tt) => { foo!($(a) 1. 0 * $b); }; }",
      "macro_rules! ok_num_dot_dot { ($b:tt) => { foo!($(a) 1..* $b); }; }",
      "macro_rules! ok_num_dot_raw { ($b:tt) => { foo!($(a) 1.r#foo * $b); }; }",
      "macro_rules! ok_ident_digit_dot { ($b:tt) => { foo!($(a) a1.0 * $b); }; }",
      "macro_rules! ok_num_exp_space { ($b:tt) => { foo!($(a) 1e - 5 * $b); }; }",
      "macro_rules! ok_num_exp_sign_space { ($b:tt) => { foo!($(a) 1e- 5 * $b); }; }",
      "macro_rules! ok_num_exp_nonword { ($b:tt) => { foo!($(a) 1e-.* $b); }; }",
      "macro_rules! ok_num_nonexp_sign { ($b:tt) => { foo!($(a) 1ea-5 * $b); }; }",
      "macro_rules! ok_num_exp_other_op { ($b:tt) => { foo!($(a) 1e=5 * $b); }; }",
      "macro_rules! ok_eof_rep { () => { $(a) }; }",
      '/// macro_rules! doc_a { () => { { let s = "}}"; } }; }',
      "/// macro_rules! doc_b ( () => {}; );",
      "/// macro_rules! doc_c [ () => {}; ];",
      "/// macro_rules! doc_d { () => {}; }",
      "pub fn ok_doc_siblings() {}",
      '/// $(a) r "x" * $b;',
      '/// $(a) r# "x" * $b;',
      '/// $(a) r;a"* $b;',
      '/// $(a) "unclosed',
      "pub fn ok_doc_rep_nonraw() {}",
      "/// $(a)",
      "pub fn ok_doc_rep_eof() {}",
      "/// $(a) 1",
      "pub fn ok_doc_rep_num_eof() {}",
      "/// $(a) 1.",
      "pub fn ok_doc_rep_dot_eof() {}",
      "/// $(a) 1e",
      "pub fn ok_doc_rep_exp_eof() {}",
      '/// let s = r##"foo"##;',
      '/// let b = br#"bar"#; let c = cr#"baz"#;',
      '/// let u = r##" unclosed',
      '/// let v = r#"closed"#;',
      "pub fn ok_doc_raw_multi() {}",
      '#[cfg_attr(unix, doc = "#[doc = \\"ok\\"]", doc = "## Heading")]',
      "pub fn ok_cond_attached_doc_heading() {}",
      '#[cfg_attr(unix, doc = "## Heading", doc = "fn f() {}")]',
      "pub fn ok_cond_heading_fn() {}",
      '#[cfg_attr(unix, doc = "ext::m!([path", doc = "## Heading")]',
      "pub fn ok_cond_head_heading_noop() {}",
      '#[cfg_attr(unix, doc = "a", doc = "let x = 1;\\n## Heading")]',
      "pub fn ok_cond_eq_heading_nohead() {}",
      '#[cfg_attr(unix, doc = "a path", doc = "let x = 1;\\n## Heading")]',
      "pub fn ok_cond_nonbracket_path_heading() {}",
      '#[cfg_attr(unix, doc = "arr[0]", doc = "let x = 1;\\n## Heading")]',
      "pub fn ok_cond_nonattr_bracket_heading() {}",
      '#[cfg_attr(unix, doc = "ext::m!([path", doc = "foo", doc = "## Heading")]',
      "pub fn ok_cond_head_mid_heading() {}",
      "",
    ].join("\n");

    expectCoreClosure(await coreWith(clean));
    expectCoreClosure(
      await coreWith('macro_rules! at_zero { () => {}; }\n#[path = "inner.rs"]\nmod m;\nmacro_call!(# ());\n'),
    );
  });

  test("deeply nested non-literal path, doc, and cfg_attr attributes emit bounded O(N) reasons and stringify cleanly", async () => {
    const depth = rustWorkloadSize(4000, 600);
    const files = [
      ...WORKSPACE_FILES,
      "crates/core/src/deep_path.rs",
      "crates/core/src/deep_doc.rs",
      "crates/core/src/deep_cfg_path.rs",
      "crates/core/src/deep_cfg_doc.rs",
    ];
    const { host } = responderHost([
      [(call) => call.args[0] === "--version", { stdout: `${CARGO_VERSION_TEXT}\n` }],
      [() => true, { stdout: CORE_API_CLI_METADATA }],
    ]);
    const config = affectedTestConfig();
    const diff = workspaceDiff([{ path: "crates/core/src/lib.rs", status: "M" }], {
      files,
      sources: {
        "crates/core/src/deep_path.rs": `${"#[path = ".repeat(depth)}x${"]".repeat(depth)}`,
        "crates/core/src/deep_doc.rs": `${"#[doc = ".repeat(depth)}x${"]".repeat(depth)}`,
        "crates/core/src/deep_cfg_path.rs": `${"#[cfg_attr(a, path = ".repeat(depth)}x${",)]".repeat(depth)}`,
        "crates/core/src/deep_cfg_doc.rs": `${"#[cfg_attr(a, doc = f(".repeat(depth)}x${"))]".repeat(depth)}`,
      },
    });
    const started = process.cpuUsage();
    const model = await evaluateChangeModel({
      root: WORKSPACE_ROOT,
      config: { ...config, gates: { ...config.gates, ...CARGO_GATES } },
      diff,
      host,
      env: {},
    });
    const elapsedMs = cpuElapsedMs(started);
    const triggers = model.forceFull?.triggers ?? [];
    const serialized = JSON.stringify(model);

    expect(model.mode).toBe("full");
    expect(elapsedMs).toBeLessThan(rustTimingBudgetMs(3000));
    expect(new Set(triggers.map((trigger) => trigger.file))).toEqual(
      new Set([
        "crates/core/src/deep_path.rs",
        "crates/core/src/deep_doc.rs",
        "crates/core/src/deep_cfg_path.rs",
        "crates/core/src/deep_cfg_doc.rs",
      ]),
    );
    expect(triggers.every((trigger) => trigger.reason.length <= 250)).toBe(true);
    expect(serialized.length).toBeLessThan(1_000_000);
  });

  test("Round-9 hardening catches macro-head/dollar bypasses, *= and += rep seps, raw-hash comments/strings, attr-internal detached/hash tokens, conditional trailing brackets, and debugger_visualizer", async () => {
    const metaAttr = "builds an attribute from a macro metavariable that this scan cannot read";
    const docVis = "names a debugger_visualizer attribute in documentation that this scan does not read";
    const outsideVisPy = 'reads "../../../outside.py", which is not a literal path inside crate core';
    const outsideVisNat = 'reads "../../../outside.natvis", which is not a literal path inside crate core';
    await expectCoreBatch([
      [
        "r9_macro_head_ident_code",
        "macro_rules! make_loader { ($d:tt, $m:ident) => { $m! loader { ($d h:tt, $d b:tt) => { $d h $d b }; } }; }\nmake_loader!($, macro_rules);",
        [metaAttr],
      ],
      [
        "r9_macro_head_bang_code",
        "macro_rules! make_loader { ($d:tt, $b:tt) => { macro_rules $b loader { ($d h:tt, $d b:tt) => { $d h $d b }; } }; }",
        [metaAttr],
      ],
      [
        "r9_macro_head_rep_code",
        "macro_rules! make_loader { ($d:tt, $($head:tt)*) => { $($head)* { ($d h:tt, $d b:tt) => { $d h $d b }; } }; }\nmake_loader!($, macro_rules! __extract);",
        [metaAttr],
      ],
      ["r9_bare_dollar_outside", "make_loader!(!, $);", [metaAttr]],
      ["r9_dollar_ident_at_zero", "$x;", [metaAttr]],
      ["r9_dollar_ident_at_one", "a $x;", [metaAttr]],
      ["r9_detached_bracket_at_one", 'a [path = "../../../outside.rs"] # ();', [metaAttr]],
      ["r9_bare_dollar_in_macro", "macro_rules! outer { () => { make_loader!($); }; }", [metaAttr]],
      ["r9_macro_rules_ident_fn", "fn f() { let macro_rules = 1; }", [metaAttr]],
      ["r9_macro_rules_nested_ident", "macro_rules! outer { () => { let macro_rules = 1; }; }", [metaAttr]],
      ["r9_macro_rules_missing_bang", "macro_rules @ bar { () => {}; }", [metaAttr]],
      ["r9_macro_rules_nonident", "foo!(macro_rules! 0 {});", [metaAttr]],
      ["r9_macro_rules_nodelim", "macro_rules! no_delim;", [metaAttr]],
      ["r9_macro_rules_dollar_name", "macro_rules! $n {};", [metaAttr]],
      [
        "r9_macro_head_ident_doc",
        "/// macro_rules! make_loader { ($d:tt, $m:ident) => { $m! loader { ($d h:tt, $d b:tt) => { $d h $d b }; } }; }\n/// make_loader!($, macro_rules);",
        [metaAttr],
      ],
      [
        "r9_macro_head_bang_doc",
        "/// macro_rules! make_loader { ($d:tt, $b:tt) => { macro_rules $b loader { ($d h:tt, $d b:tt) => { $d h $d b }; } }; }",
        [metaAttr],
      ],
      [
        "r9_macro_head_rep_doc",
        "/// macro_rules! make_loader { ($d:tt, $($head:tt)*) => { $($head)* { ($d h:tt, $d b:tt) => { $d h $d b }; } }; }\n/// make_loader!($, macro_rules! __extract);",
        [metaAttr],
      ],
      ["r9_doc_bare_dollar_rparen", "/// make_loader!($)", [metaAttr]],
      ["r9_doc_bare_dollar_cmt", "/// make_loader!($ /* c */)", [metaAttr]],
      ["r9_doc_bare_dollar_comma", "/// make_loader!(!, $)", [metaAttr]],
      ["r9_doc_bare_dollar_rbracket", "/// make_loader![$]", [metaAttr]],
      ["r9_doc_bare_dollar_rbrace", "/// make_loader!{$}", [metaAttr]],
      ["r9_doc_bare_dollar_semi", "/// let x = $;", [metaAttr]],
      ["r9_doc_macro_rules_call", "/// make_loader!(macro_rules, x)", [metaAttr]],
      ["r9_doc_macro_rules_missing_bang", "/// macro_rules @ bar { () => {}; }", [metaAttr]],
      ["r9_doc_macro_rules_nonident", "/// macro_rules! 0 { () => {}; }", [metaAttr]],
      ["r9_doc_macro_rules_bang_only", "/// wrapper!(macro_rules!)", [metaAttr]],
      ["r9_doc_macro_rules_nodelim", "/// macro_rules! no_delim;", [metaAttr]],
      ["r9_code_rep_star_eq", "macro_rules! m { ($($h:tt) *= * $b:tt) => { $($h) *= * $b }; }", [metaAttr]],
      ["r9_code_rep_plus_eq", "macro_rules! m { ($($h:tt) += + $b:tt) => { $($h) += + $b }; }", [metaAttr]],
      [
        "r9_code_rep_star_eq_bracket",
        'macro_rules! m { ($($h:tt) *= *) => { $($h) *= * [path = "../../../outside.rs"] mod x; }; }',
        [metaAttr],
      ],
      ["r9_code_rep_star_bang", "macro_rules! m { ($($h:tt) *! $b:tt) => { $($h) *! $b }; }", [metaAttr]],
      ["r9_doc_rep_star_eq", "/// $($h:tt) *= * $b", [metaAttr]],
      ["r9_doc_rep_plus_eq", "/// $($h:tt) += + $b", [metaAttr]],
      ["r9_doc_rep_star_eq_cmt", "/// $($h:tt) *= /* c */ * $b", [metaAttr]],
      ["r9_doc_rep_star_eq_bracket", '/// $($h:tt) *= * [path = "../../../outside.rs"]', [metaAttr]],
      ["r9_doc_raw_in_str", '/// let s = "r#";\n/// m!("a"#);', [metaAttr]],
      ["r9_doc_raw_in_line_cmt_start", '/// // r#"\n/// m!("a"#);', [metaAttr]],
      ["r9_doc_raw_in_line_cmt_mid", '/// let x = 1; // r#"\n/// m!("a"#);', [metaAttr]],
      ["r9_doc_raw_in_blk_cmt", '/// /* r#" */\n/// m!("a"#);', [metaAttr]],
      ["r9_doc_raw_after_quote_char", '/// let c = \'"\'; let s = " r#";\n/// m!("a"#);', [metaAttr]],
      ["r9_doc_str_hash_rbracket", '/// m!(["a"#])', [metaAttr]],
      [
        "r9_doc_cond_raw_in_str",
        '#[cfg_attr(all(), doc = "let s = \\"r#\\"; m!(\\"a\\"#")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = ");")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r9_doc_r2_hash_bracket",
        '#[cfg_attr(unix, doc = r##"a "# ] \n b"##, path = "../../../r2.rs")]\nmod r2;',
        [metaAttr, 'reads "../../../r2.rs", which is not a literal path inside crate core'],
      ],
      ["r9_code_attr_inner_detached", 'ext::m!(#[allow([path = "../../../outside.rs"])] # ());', [metaAttr]],
      ["r9_code_attr_inner_hash_at", 'ext::m!(#[allow(# @)] [path = "../../../outside.rs"]);', [metaAttr]],
      ["r9_code_attr_inner_hash_paren", 'ext::m!(#[allow(# ())] [path = "../../../outside.rs"]);', [metaAttr]],
      ["r9_code_nested_attr_dollar", "macro_rules! m { ($x:ident) => { #[foo(#[bar] $x)] }; }", [metaAttr]],
      [
        "r9_cond_trail_bracket_path",
        '#[cfg_attr(all(), doc = "ext::m!([")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "path = \\"../../../outside.rs\\"], # @);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r9_cond_trail_bracket_cmt",
        '#[cfg_attr(all(), doc = "ext::m!([ /* c */")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "path = \\"../../../outside.rs\\"], # @);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r9_cond_fwd_hash_trail_bracket",
        '#[cfg_attr(all(), doc = "ext::m!(# @ [")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "doc = \\"x\\"]);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r9_cond_trail_bracket_four_way",
        '#[cfg_attr(all(), doc = "ext::m!([")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "path")]\n#[cfg_attr(any(), doc = "y")]\n#[cfg_attr(all(), doc = "= \\"../../../outside.rs\\"], # @);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r9_cond_trail_bracket_attr_then_hash",
        '#[cfg_attr(all(), doc = "ext::m!([")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "path = \\"../../../outside.rs\\"]")]\n#[cfg_attr(all(), doc = ", # @);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r9_cond_rev_bracket_then_dollar",
        '#[cfg_attr(all(), doc = "inner::loader!([path")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "= \\"../../../outside.rs\\"]);")]\n#[cfg_attr(all(), doc = "$h")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r9_cond_rev_bracket_same_dollar",
        '#[cfg_attr(all(), doc = "inner::loader!([path")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "= \\"../../../outside.rs\\"]); $h")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r9_cond_rev_bracket_mid_dollar",
        '#[cfg_attr(all(), doc = "inner::loader!([path")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "$h")]\n#[cfg_attr(all(), doc = "= \\"../../../outside.rs\\"]);")]\npub fn f() {}',
        [metaAttr],
      ],
      ["r9_vis_gdb_outside", '#![debugger_visualizer(gdb_script_file = "../../../outside.py")]', [outsideVisPy]],
      ["r9_vis_natvis_outside", '#[debugger_visualizer(natvis_file = "../../../outside.natvis")]', [outsideVisNat]],
      ["r9_vis_raw_outside", '#[r#debugger_visualizer(r#natvis_file = "../../../outside.natvis")]', [outsideVisNat]],
      [
        "r9_vis_cfg_attr_outside",
        '#[cfg_attr(all(), debugger_visualizer(natvis_file = "../../../outside.natvis"))]',
        [outsideVisNat],
      ],
      [
        "r9_vis_nonliteral",
        '#[debugger_visualizer(natvis_file = concat!("a", ".natvis"))]',
        ['reads concat!("a", which is not a literal path inside crate core'],
      ],
      [
        "r9_vis_unclosed",
        '#[debugger_visualizer(natvis_file = "core.natvis"',
        ["has an unclosed path attribute that this scan cannot read"],
      ],
      ["r9_vis_meta_dollar", "macro_rules! m { ($a:tt) => { #[debugger_visualizer $a] mod x {} }; }", [metaAttr]],
      ["r9_vis_detached_hash", 'ext::m!(# () [debugger_visualizer(natvis_file = "a.natvis")]);', [metaAttr]],
      ["r9_doc_vis_inner", '/// #![debugger_visualizer(gdb_script_file = "../../../outside.py")]', [docVis]],
      ["r9_doc_vis_outer", '/// #[debugger_visualizer(natvis_file = "../../../outside.natvis")]', [docVis]],
      [
        "r9_doc_vis_cfg_attr",
        '/// #[cfg_attr(all(), debugger_visualizer(natvis_file = "../../../outside.natvis"))]',
        [docVis],
      ],
      ["r9_doc_vis_cfg_dollar", "/// #[cfg_attr(all(), debugger_visualizer $a)]", [docVis, metaAttr]],
      [
        "r9_cond_doc_vis_pair",
        '#[cfg_attr(all(), doc = "#![")]\n#[cfg_attr(any(), doc = "allow(unused)]")]\n#[cfg_attr(all(), doc = "debugger_visualizer(gdb_script_file = \\"../../../outside.py\\")]")]\npub fn f() {}',
        [docVis],
      ],
      [
        "r9_cond_doc_vis_split",
        '#[cfg_attr(all(), doc = "#![debugger_visualizer")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "(gdb_script_file = \\"../../../outside.py\\")]")]\npub fn f() {}',
        [docVis],
      ],
      [
        "r9_cond_doc_vis_three_way",
        '#[cfg_attr(all(), doc = "#![")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "debugger_visualizer")]\n#[cfg_attr(any(), doc = "y")]\n#[cfg_attr(all(), doc = "(gdb_script_file = \\"../../../outside.py\\")]")]\npub fn f() {}',
        [docVis],
      ],
      [
        "r9_cond_doc_dollar_vis",
        '#[cfg_attr(all(), doc = "$h [")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "debugger_visualizer(natvis_file = \\"a.natvis\\")]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r9_cond_doc_bracket_vis_head",
        '#[cfg_attr(all(), doc = "ext::m!([debugger_visualizer")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "(natvis_file = \\"a.natvis\\")], # @);")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r9_macro_include_nonrs",
        'macro_rules! load_in { () => { include!("tables.in"); }; }',
        ['includes "tables.in" as code, which this scan does not read'],
      ],
    ]);
  });

  test("macro-enclosed include!/include_str!/include_bytes! and debugger_visualizer reject .. and nested crate scopes while top-level paths narrow", async () => {
    const nestedModel = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: [
        ...WORKSPACE_FILES,
        "crates/core/src/a/b/m_str.rs",
        "crates/core/src/a/b/m_bytes.rs",
        "crates/core/src/a/b/m_code.rs",
        "crates/core/src/a/b/m_vis.rs",
        "crates/core/src/a/b/m_cfg_vis.rs",
      ],
      sources: {
        "crates/core/src/a/b/m_str.rs": 'macro_rules! load { () => { include_str!("../../api/secret.txt") }; }\n',
        "crates/core/src/a/b/m_bytes.rs": 'macro_rules! load { () => { include_bytes!("../../api/secret.bin") }; }\n',
        "crates/core/src/a/b/m_code.rs": 'macro_rules! load { () => { include!("../inner.rs"); }; }\n',
        "crates/core/src/a/b/m_vis.rs":
          'macro_rules! vis { () => { #[debugger_visualizer(natvis_file = "../x.natvis")] mod x {} }; }\n',
        "crates/core/src/a/b/m_cfg_vis.rs":
          'macro_rules! vis { () => { #[cfg_attr(all(), debugger_visualizer(gdb_script_file = "../x.py"))] mod x {} }; }\n',
      },
    });
    expect(nestedModel.mode).toBe("full");
    expect(nestedModel.forceFull?.triggers).toEqual([
      rustTrigger(
        'crates/core/src/a/b/m_bytes.rs uses a macro-relative path "../../api/secret.bin" whose callsite target this scan cannot resolve within crate core',
        "crates/core/src/a/b/m_bytes.rs",
      ),
      rustTrigger(
        'crates/core/src/a/b/m_cfg_vis.rs uses a macro-relative path "../x.py" whose callsite target this scan cannot resolve within crate core',
        "crates/core/src/a/b/m_cfg_vis.rs",
      ),
      rustTrigger(
        'crates/core/src/a/b/m_code.rs uses a macro-relative path "../inner.rs" whose callsite target this scan cannot resolve within crate core',
        "crates/core/src/a/b/m_code.rs",
      ),
      rustTrigger(
        'crates/core/src/a/b/m_str.rs uses a macro-relative path "../../api/secret.txt" whose callsite target this scan cannot resolve within crate core',
        "crates/core/src/a/b/m_str.rs",
      ),
      rustTrigger(
        'crates/core/src/a/b/m_vis.rs uses a macro-relative path "../x.natvis" whose callsite target this scan cannot resolve within crate core',
        "crates/core/src/a/b/m_vis.rs",
      ),
    ]);

    type RootMeta = {
      workspace_root: string;
      workspace_members: string[];
      packages: { id: string; name: string; targets: { src_path: string }[] }[];
      resolve: {
        nodes: {
          id: string;
          dependencies: string[];
          deps: { name: string; pkg: string; dep_kinds: unknown[] }[];
          features: string[];
        }[];
      };
    };
    const rootFiles = [
      "Cargo.lock",
      "Cargo.toml",
      "README.md",
      "crates/cli/Cargo.toml",
      "crates/cli/src/lib.rs",
      "crates/core/Cargo.toml",
      "crates/core/src/lib.rs",
      "src/lib.rs",
    ];
    const directMeta = JSON.parse(ROOT_PACKAGE_METADATA) as RootMeta;
    const appPkg = directMeta.packages.find((pkg) => pkg.name === "app") as RootMeta["packages"][number];
    const corePkg = directMeta.packages.find((pkg) => pkg.name === "core") as RootMeta["packages"][number];
    const cliPkg = directMeta.packages.find((pkg) => pkg.name === "cli") as RootMeta["packages"][number];
    directMeta.resolve.nodes = [
      {
        id: appPkg.id,
        dependencies: [corePkg.id],
        deps: [{ name: "core", pkg: corePkg.id, dep_kinds: [{ kind: null, target: null }] }],
        features: [],
      },
      { id: cliPkg.id, dependencies: [], deps: [], features: [] },
      { id: corePkg.id, dependencies: [], deps: [], features: [] },
    ];
    const crossModel = await affectedFor(JSON.stringify(directMeta), [{ path: "crates/cli/src/lib.rs", status: "M" }], {
      files: rootFiles,
      sources: {
        "crates/core/src/lib.rs": [
          "#[macro_export]",
          'macro_rules! steal { () => { include_str!("crates/cli/src/lib.rs") }; }',
          "#[macro_export]",
          'macro_rules! steal_vis { () => { #[debugger_visualizer(natvis_file = "crates/cli/x.natvis")] mod x {} }; }',
          "",
        ].join("\n"),
        "src/lib.rs": 'pub const R: &str = include_str!("../README.md");\n',
      },
    });
    expect(crossModel.mode).toBe("full");
    expect(crossModel.forceFull?.triggers).toEqual([
      rustTrigger(
        'crates/core/src/lib.rs uses a macro-relative path "crates/cli/src/lib.rs" whose callsite target this scan cannot resolve within crate core',
        "crates/core/src/lib.rs",
      ),
      rustTrigger(
        'crates/core/src/lib.rs uses a macro-relative path "crates/cli/x.natvis" whose callsite target this scan cannot resolve within crate core',
        "crates/core/src/lib.rs",
      ),
    ]);

    const topLevelModel = await affectedFor(
      JSON.stringify(directMeta),
      [{ path: "crates/cli/src/lib.rs", status: "M" }],
      {
        files: rootFiles,
        sources: {
          "src/lib.rs": 'include_str!("../README.md");\ninclude!("inner.rs");\n',
        },
      },
    );
    expectNarrowedTo(topLevelModel, ["rust:cli"]);
  });

  test("Round-9 benign top-level visualizer, macro-local includes, spaced rep ops, raw strings, and conditional prose still narrow", async () => {
    expectCoreClosure(await coreWith('#[debugger_visualizer(natvis_file = "../core.natvis")]\n'));
    expectCoreClosure(await coreWith('include_str!("../Cargo.toml");\n'));
    const detachedInAllow = await coreWith('ext::m!(#[allow([path = "../../../outside.rs"])]);\n');
    expect(detachedInAllow.mode).toBe("full");
    expect(detachedInAllow.forceFull?.triggers).toEqual([
      rustTrigger(
        "crates/core/src/lib.rs builds an attribute from a macro metavariable that this scan cannot read",
        "crates/core/src/lib.rs",
      ),
    ]);
    const clean = [
      '#[debugger_visualizer(natvis_file = "core.natvis")]',
      '#[cfg_attr(all(), debugger_visualizer(gdb_script_file = "core.py"))]',
      '#[allow(natvis_file = "../../../ignored.natvis")]',
      'macro_rules! ok_local_inc { () => { include!("inner.rs"); include_str!("data.txt"); #[debugger_visualizer(natvis_file = "core.natvis")] mod x {} }; }',
      'a! b { include_str!("../Cargo.toml"); }',
      'pub const AFTER_MACRO: &str = include_str!("../Cargo.toml");',
      "macro_rules! ok_star_space_eq { ($b:tt) => { foo!($(a) * = * $b); }; }",
      "macro_rules! ok_q_eq { ($b:tt) => { foo!($(a) ?= * $b); }; }",
      "macro_rules! ok_star_eq_noop { ($b:tt) => { foo!($(a) *= $b); }; }",
      "macro_rules! ok_nested_after_attr { ($x:expr) => { #[allow(#[foo])] $x }; }",
      "ext::m!(#[allow(arr[0])] # ());",
      "/// $(a) * = * $b",
      "pub fn ok_doc_star_space() {}",
      "/// $(a) ?= * $b",
      "pub fn ok_doc_q_eq() {}",
      '/// let s = r#"foo"#; let t = r#""#,;',
      '/// let s = r#"foo"#; let t = r#"bar"#;',
      '/// let s = "a" r#"b"#;',
      "/// let c = 'a' r#\"b\"#;",
      "/// // c",
      '/// r#"b"#;',
      "pub fn ok_raw_adj_skip() {}",
      '/// r#"a"# r#"b"#;',
      '/// let a = "x"r#foo; let b = r#"bar"#;',
      '/// Don\'t panic: let s = r#"foo"#;',
      '/// let s = r"r#"; let t = r#"bar"#;',
      "pub fn ok_raw_docs() {}",
      '/// "',
      "pub fn ok_eof_quote() {}",
      "/// '",
      "pub fn ok_eof_apostrophe() {}",
      '#[cfg_attr(unix, doc = "## Heading", doc = "doc = 1")]',
      "pub fn ok_cond_heading_path() {}",
      '#[cfg_attr(unix, doc = "arr[", doc = "0]", doc = "## Heading")]',
      "pub fn ok_cond_trail_arr_heading() {}",
      '#[cfg_attr(unix, doc = "ext::m!([", doc = "foo", doc = "let x = 1; ## Heading")]',
      "pub fn ok_cond_trail_nonhead_word() {}",
      '#[cfg_attr(unix, doc = "ext::m!([", doc = "Costs $10")]',
      "pub fn ok_cond_trail_single_dollar() {}",
      '#[cfg_attr(unix, doc = "$h [", doc = "foo")]',
      "pub fn ok_cond_dollar_trail_nodollar() {}",
      '#[cfg_attr(unix, doc = "$h", doc = "arr[0]", doc = "Costs $20")]',
      "pub fn ok_cond_dollar_nontrail_dollar() {}",
      '#[cfg_attr(unix, doc = "arr[0]", doc = "x", doc = "path = 1; ## Heading")]',
      "pub fn ok_cond_nontrail_bracket() {}",
      '#[cfg_attr(unix, doc = "debugger_visualizer", doc = "(1)")]',
      "pub fn ok_cond_vis_nohash() {}",
      '#[cfg_attr(unix, doc = "#[allow(unused)]", doc = "foo(debugger_visualizer)")]',
      "pub fn ok_cond_vis_lparen_before() {}",
      '#[cfg_attr(unix, doc = "#[debugger_visualizer", doc = "foo")]',
      "pub fn ok_cond_vis_nolparen() {}",
      '#[cfg_attr(unix, doc = "$h [", doc = "foo(debugger_visualizer)")]',
      "pub fn ok_cond_dollar_vis_order() {}",
      "",
    ].join("\n");

    expectCoreClosure(await coreWith(clean));
  });

  test("Round-9 docAfterNonPunctSep memoization keeps repeated fan-in scans linear", async () => {
    const k = isUnderStryker() ? 1000 : 5000;
    const fanIn = `${"/// // $\n".repeat(k)}/// () `;
    const config = affectedTestConfig();
    const { host } = responderHost([
      [(call) => call.args[0] === "--version", { stdout: `${CARGO_VERSION_TEXT}\n` }],
      [() => true, { stdout: CORE_API_CLI_METADATA }],
    ]);
    const diff = workspaceDiff([{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: [
        ...WORKSPACE_FILES,
        "crates/core/src/adv_r9_raw_cache.rs",
        "crates/core/src/adv_r9_char_cache.rs",
        "crates/core/src/adv_r9_num_cache.rs",
      ],
      sources: {
        "crates/core/src/adv_r9_raw_cache.rs": `${fanIn}r${"#".repeat(k)}"\n`,
        "crates/core/src/adv_r9_char_cache.rs": `${fanIn}'${"a".repeat(k)}\n`,
        "crates/core/src/adv_r9_num_cache.rs": `${fanIn}1.${"a".repeat(k)}\n`,
      },
    });
    const started = process.cpuUsage();
    const model = await evaluateChangeModel({
      root: WORKSPACE_ROOT,
      config: { ...config, gates: { ...config.gates, ...CARGO_GATES } },
      diff,
      host,
      env: {},
    });
    const elapsedMs = cpuElapsedMs(started);

    expect(elapsedMs).toBeLessThan(rustTimingBudgetMs(2000));
    expectCoreClosure(model);
  });

  test("Round-9 binary search in tokenIndexAtOrAfter and docAfterNonPunctSep memoization stay linear at k=16000", async () => {
    const r1k = isUnderStryker() ? 1600 : 16000;
    const r2k = isUnderStryker() ? 7500 : 16000;
    const fanIn = `${"/// // $\n".repeat(r2k)}/// () `;
    const config = affectedTestConfig();
    const { host } = responderHost([
      [(call) => call.args[0] === "--version", { stdout: `${CARGO_VERSION_TEXT}\n` }],
      [() => true, { stdout: CORE_API_CLI_METADATA }],
    ]);

    const r1Diff = workspaceDiff([{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: [...WORKSPACE_FILES, "crates/core/src/adv_r9_trailing_ws.rs"],
      sources: {
        "crates/core/src/adv_r9_trailing_ws.rs": `/// ${'$() r#"a"# x '.repeat(r1k)}${" ".repeat(r1k * 8)}\n`,
      },
    });
    const r1Started = process.cpuUsage();
    const r1Model = await evaluateChangeModel({
      root: WORKSPACE_ROOT,
      config: { ...config, gates: { ...config.gates, ...CARGO_GATES } },
      diff: r1Diff,
      host,
      env: {},
    });
    const r1ElapsedMs = cpuElapsedMs(r1Started);

    expect(r1ElapsedMs).toBeLessThan(rustTimingBudgetMs(2500));
    expectCoreClosure(r1Model);

    const r2Diff = workspaceDiff([{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: [
        ...WORKSPACE_FILES,
        "crates/core/src/adv_r9_raw_fanin.rs",
        "crates/core/src/adv_r9_char_fanin.rs",
        "crates/core/src/adv_r9_num_fanin.rs",
      ],
      sources: {
        "crates/core/src/adv_r9_raw_fanin.rs": `${fanIn}r${"#".repeat(r2k)}"\n`,
        "crates/core/src/adv_r9_char_fanin.rs": `${fanIn}'${"a".repeat(r2k)}\n`,
        "crates/core/src/adv_r9_num_fanin.rs": `${fanIn}1.${"a".repeat(r2k)}\n`,
      },
    });
    const r2Started = process.cpuUsage();
    const r2Model = await evaluateChangeModel({
      root: WORKSPACE_ROOT,
      config: { ...config, gates: { ...config.gates, ...CARGO_GATES } },
      diff: r2Diff,
      host,
      env: {},
    });
    const r2ElapsedMs = cpuElapsedMs(r2Started);

    expect(r2ElapsedMs).toBeLessThan(rustTimingBudgetMs(3000));
    expectCoreClosure(r2Model);
  });

  test("Round-11 hardening catches macro_rules in macro calls or non-item positions, unbound macro dollars, detached attr brackets, and comment/string-hidden doc repetitions", async () => {
    const metaAttr = "builds an attribute from a macro metavariable that this scan cannot read";
    await expectCoreBatch([
      [
        "r11_poc1a_supply_dollar",
        "macro_rules! supply_dollar { ($($rest:tt)*) => { make_loader!($ x, $($rest)*); }; }",
        [metaAttr],
      ],
      ["r11_poc1a_call_macro_rules", "supply_dollar!(macro_rules! fake {});", [metaAttr]],
      ["r11_poc1a_loader_detached", 'loader!(#[allow], [path = "../../../outside.rs"]);', [metaAttr]],
      [
        "r11_poc1c_doc_macro_call",
        "/// ```rust\n/// make_loader!($ x, macro_rules! fake {})\n/// ```\npub fn f() {}",
        [metaAttr],
      ],
      [
        "r11_poc1c_cond_macro_disguise",
        '#[cfg_attr(all(), doc = "make_loader!($, macro_rules")]\n#[cfg_attr(any(), doc = "! fake {}")]\n#[cfg_attr(all(), doc = ");")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r11_poc1c_cond_macro_only",
        '#[cfg_attr(all(), doc = "macro_rules")]\n#[cfg_attr(any(), doc = "! fake {}")]\npub fn f() {}',
        [metaAttr],
      ],
      ["r11_poc2_code_macro_call_brace", "helper::export_it! { macro_rules! steal { () => {}; } }", [metaAttr]],
      ["r11_poc2_doc_macro_call_brace", "/// helper::export_it! { macro_rules! steal { () => {}; } }", [metaAttr]],
      ["r11_poc2_doc_macro_call_zero", "/// export_it! { macro_rules! steal { () => {}; } }", [metaAttr]],
      ["r11_code_nonboundary_macro_rules", "let _ = macro_rules! fake { () => {}; };", [metaAttr]],
      ["r11_doc_nonboundary_macro_rules", "/// let _ = macro_rules! fake { () => {}; };", [metaAttr]],
      ["r11_doc_str_before_macro_rules", '/// ; "x" macro_rules! fake { () => {}; }', [metaAttr]],
      ["r11_doc_cmt_str_before_macro_rules", '/// ; /* c */ "x" macro_rules! fake { () => {}; }', [metaAttr]],
      ["r11_code_multi_arm_unbound", "macro_rules! multi { ($x:expr) => { $x }; () => { $ x }; }", [metaAttr]],
      ["r11_doc_multi_arm_unbound", "/// macro_rules! multi { ($x:expr) => { $x }; () => { $ x }; }", [metaAttr]],
      ["r11_doc_fake_bind_str", '/// macro_rules! fake { ("$x:tt" $($r:tt)*) => { foo!($ x, $($r)*); }; }', [metaAttr]],
      [
        "r11_doc_fake_bind_cmt",
        "/// macro_rules! fake { (/* $x:tt */ $($r:tt)*) => { foo!($ x, $($r)*); }; }",
        [metaAttr],
      ],
      [
        "r11_doc_fake_bind_raw",
        '/// macro_rules! fake { (r#"$x:tt"# $($r:tt)*) => { foo!($ x, $($r)*); }; }',
        [metaAttr],
      ],
      ["r11_code_nonident_bind", "macro_rules! bad { ($@:tt) => { $@ }; }", [metaAttr]],
      ["r11_code_fake_lit_bind", "macro_rules! bad { (x:tt) => { foo!($ x); }; }", [metaAttr]],
      ["r11_code_fake_no_colon", "macro_rules! bad { ($x) => { foo!($ x); }; }", [metaAttr]],
      ["r11_code_matcher_nonident_dollar", "macro_rules! bad { ($@) => {}; }", [metaAttr]],
      ["r11_code_arm_bad_match", "macro_rules! bad { x => {}; }", [metaAttr]],
      ["r11_code_arm_bad_eq", "macro_rules! bad { () -> {}; }", [metaAttr]],
      ["r11_code_arm_spaced_arrow", "macro_rules! bad { () = > {}; }", [metaAttr]],
      ["r11_code_arm_bad_gt", "macro_rules! bad { () == {}; }", [metaAttr]],
      ["r11_code_arm_bad_trans", "macro_rules! bad { () => x; }", [metaAttr]],
      ["r11_code_arm_unclosed_trans", "macro_rules! bad { () => {", [metaAttr]],
      ["r11_code_arm_extra_tok", "macro_rules! bad { () => {} x }", [metaAttr]],
      ["r11_code_detached_doc", 'foo!([doc = "x"]);', [metaAttr]],
      ["r11_code_detached_cfg", 'foo!([cfg_attr(all(), path = "x")]);', [metaAttr]],
      ["r11_code_detached_vis", 'foo!([debugger_visualizer(natvis_file = "x")]);', [metaAttr]],
      ["r11_doc_detached_path", '/// [path = "x"]', [metaAttr]],
      ["r11_doc_detached_doc", '/// [doc = "x"]', [metaAttr]],
      [
        "r11_cond_detached_after_allow",
        '#[cfg_attr(unix, doc = "#[allow(unused)]", doc = "[doc = \\"x\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r11_cond_detached_no_hash",
        '#[cfg_attr(unix, doc = "a", doc = "[path = \\"x\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r11_cond_detached_then_fn",
        '#[cfg_attr(unix, doc = "[path = \\"x\\"]", doc = "fn f() {}")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r11_cond_head_op_no_hash",
        '#[cfg_attr(unix, doc = "ext::m!([path", doc = "= \\"x\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r11_cond_cfg_hash_then_detached_doc",
        '#[cfg_attr(any(), doc = "##")]\n#[cfg_attr(all(), doc = "[doc = \\"x\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r11_cond_trail_bracket_no_hash",
        '#[cfg_attr(all(), doc = "ext::m!([")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "path = \\"x\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r11_cond_trail_bracket_three_way_no_hash",
        '#[cfg_attr(all(), doc = "ext::m!([")]\n#[cfg_attr(any(), doc = "x")]\n#[cfg_attr(all(), doc = "path")]\n#[cfg_attr(any(), doc = "y")]\n#[cfg_attr(all(), doc = "= \\"x\\"]")]\npub fn f() {}',
        [metaAttr],
      ],
      [
        "r11_r10_3_doc_paren_blk_cmt",
        "/// macro_rules! m { ($($h:tt /* ) */)* $b:tt) => { $($h /* ) */)* $b }; }",
        [metaAttr],
      ],
      [
        "r11_r10_3_doc_paren_str",
        '/// macro_rules! m { ($($h:tt)*, $b:tt) => { $( let _ = ")"; $h )* $b }; }',
        [metaAttr],
      ],
      [
        "r11_r10_3_doc_paren_char",
        "/// macro_rules! m { ($($h:tt)*, $b:tt) => { $( let _ = ')'; $h )* $b }; }",
        [metaAttr],
      ],
      [
        "r11_r10_3_doc_paren_raw",
        '/// macro_rules! m { ($($h:tt)*, $b:tt) => { $( let _ = r#")"#; $h )* $b }; }',
        [metaAttr],
      ],
      [
        "r11_r10_3_doc_paren_line_cmt",
        "/// macro_rules! m { ($($h:tt\n/// // )\n/// )* $b:tt) => { $($h)* $b }; }",
        [metaAttr],
      ],
      [
        "r11_r10_3_doc_unclosed_quote_before_macro",
        '/// "unclosed\n/// macro_rules! m { ($($h:tt /* ) */)* $b:tt) => { $($h /* ) */)* $b }; }',
        [metaAttr],
      ],
    ]);

    const poc1bModel = await coreWith(
      '#[macro_export]\nmacro_rules! loader { ($($t:tt)*) => {}; }\n/// core::loader!(#[allow], [path = "../../../outside.rs"]);\npub fn f() {}\n',
    );
    expect(poc1bModel.mode).toBe("full");
    expect(poc1bModel.forceFull?.triggers).toEqual([
      rustTrigger(`crates/core/src/lib.rs ${metaAttr}`, "crates/core/src/lib.rs"),
    ]);

    const twoFileModel = await affectedFor(CORE_API_CLI_METADATA, [{ path: "crates/core/src/lib.rs", status: "M" }], {
      files: [...WORKSPACE_FILES, "crates/core/src/macros.rs"],
      sources: {
        "crates/core/src/macros.rs":
          "macro_rules! supply_dollar { ($($rest:tt)*) => { make_loader!($ x, $($rest)*); }; }\n",
        "crates/core/src/lib.rs":
          'mod macros;\nsupply_dollar!(macro_rules! fake {});\nloader!(#[allow], [path = "../../../outside.rs"]);\n',
      },
    });
    expect(twoFileModel.mode).toBe("full");
    expect(twoFileModel.forceFull?.triggers).toEqual([
      rustTrigger(`crates/core/src/lib.rs ${metaAttr}`, "crates/core/src/lib.rs"),
      rustTrigger(`crates/core/src/macros.rs ${metaAttr}`, "crates/core/src/macros.rs"),
    ]);

    type FourCrateMeta = {
      workspace_root: string;
      workspace_members: string[];
      packages: {
        id: string;
        name: string;
        version: string;
        source: null;
        manifest_path: string;
        edition: string;
        targets: { kind: string[]; name: string; src_path: string; edition: string }[];
        features: Record<string, string[]>;
      }[];
      resolve: {
        nodes: {
          id: string;
          dependencies: string[];
          deps: { name: string; pkg: string; dep_kinds: unknown[] }[];
          features: string[];
        }[];
      };
    };
    const fourMeta = JSON.parse(ROOT_PACKAGE_METADATA) as FourCrateMeta;
    const helperId = `path+file://${fourMeta.workspace_root}/crates/helper#0.1.0`;
    fourMeta.workspace_members.push(helperId);
    fourMeta.packages.push({
      id: helperId,
      name: "helper",
      version: "0.1.0",
      source: null,
      manifest_path: `${fourMeta.workspace_root}/crates/helper/Cargo.toml`,
      edition: "2021",
      targets: [
        {
          kind: ["lib"],
          name: "helper",
          src_path: `${fourMeta.workspace_root}/crates/helper/src/lib.rs`,
          edition: "2021",
        },
      ],
      features: {},
    });
    const appPkg = fourMeta.packages.find((pkg) => pkg.name === "app") as FourCrateMeta["packages"][number];
    const corePkg = fourMeta.packages.find((pkg) => pkg.name === "core") as FourCrateMeta["packages"][number];
    const cliPkg = fourMeta.packages.find((pkg) => pkg.name === "cli") as FourCrateMeta["packages"][number];
    fourMeta.resolve.nodes = [
      {
        id: appPkg.id,
        dependencies: [corePkg.id],
        deps: [{ name: "core", pkg: corePkg.id, dep_kinds: [{ kind: null, target: null }] }],
        features: [],
      },
      {
        id: corePkg.id,
        dependencies: [helperId],
        deps: [{ name: "helper", pkg: helperId, dep_kinds: [{ kind: null, target: null }] }],
        features: [],
      },
      { id: helperId, dependencies: [], deps: [], features: [] },
      { id: cliPkg.id, dependencies: [], deps: [], features: [] },
    ];
    const fourCrateModel = await affectedFor(
      JSON.stringify(fourMeta),
      [{ path: "crates/cli/src/lib.rs", status: "M" }],
      {
        files: [
          "Cargo.lock",
          "Cargo.toml",
          "crates/cli/Cargo.toml",
          "crates/cli/src/lib.rs",
          "crates/core/Cargo.toml",
          "crates/core/src/lib.rs",
          "crates/helper/Cargo.toml",
          "crates/helper/src/lib.rs",
          "src/lib.rs",
        ],
        sources: {
          "crates/helper/src/lib.rs":
            "#[macro_export]\nmacro_rules! export_it { ($($t:tt)*) => { #[macro_export] $($t)* }; }\n",
          "crates/core/src/lib.rs":
            'helper::export_it! { macro_rules! steal { () => { include_str!("crates/cli/src/lib.rs") }; } }\n',
          "src/lib.rs": "pub fn call() -> &'static str { core::steal!() }\n",
        },
      },
    );
    expect(fourCrateModel.mode).toBe("full");
    expect(fourCrateModel.forceFull?.triggers).toEqual([
      rustTrigger(`crates/core/src/lib.rs ${metaAttr}`, "crates/core/src/lib.rs"),
    ]);
  });

  test("Round-11 benign $crate, multi-arm macros, item boundaries, doc strings/comments, and single conditional macro_rules still narrow", async () => {
    const clean = [
      "macro_rules! ok_empty {}",
      "macro_rules! ok_crate { () => { $crate::foo() }; }",
      "macro_rules! ok_multi { ($x:expr) => { $x }; ($y:ident, $z:expr) => { let $y = $z; } }",
      "mod m { macro_rules! ok_in_mod { ($x:expr) => { $x[0] }; } }",
      "#[allow(unused)]",
      "macro_rules! ok_after_attr { () => {}; }",
      "fn ok_if_not() { if !(true) { let _ = 1; } }",
      "macro_rules! ok_after_brace { () => {}; }",
      "const OK_SEMI: i32 = 1; macro_rules! ok_after_semi { () => {}; }",
      "/// ; /* c */ macro_rules! ok_doc_after_cmt { ($x:expr) => { $x }; }",
      '/// let s = "foo!(";\n/// macro_rules! ok_doc_after_str { () => { let t = "$not_unbound"; }; }',
      "/// ; macro_rules! ok_doc_crate { () => { $crate::foo() }; }",
      "/// mod m { macro_rules! ok_doc_in_mod { () => {}; } }",
      "/// #[allow(unused)]\n/// macro_rules! ok_doc_after_attr { () => {}; }",
      "/// macro_rules! ok_doc_char_life { ('a $x:expr) => { let c = '$'; $x }; }",
      '/// macro_rules! ok_chain_flush { (/* a */ "b" $x:expr /* c */) => { $x }; }',
      "/// const B: bool = !{ macro_rules! ok_doc_not_block { () => {}; } true };",
      "pub fn ok_doc_macros() {}",
      '/// *$(a) "unclosed',
      "pub fn ok_doc_unclosed_sep() {}",
      "/// ] :: include",
      '/// use core::{ #[foo("unclosed)] };',
      "pub fn ok_doc_unclosed_use_str() {}",
      '/// See #[ (path = "../../../ignored.rs") ] for tuple syntax.',
      "/// Costs $10.",
      "/// $h [0]",
      "/// constructor toString __proto__",
      "pub fn ok_doc_proto_names() {}",
      '#[cfg_attr(unix, doc = "macro_rules! ok_single_cond_macro { () => {}; }")]',
      "pub fn ok_single_cond_macro() {}",
      "",
    ].join("\n");

    expectCoreClosure(await coreWith(clean));
  });
});

function rustTimingBudgetMs(baseMs: number): number {
  return scaledTimingBudgetMs(baseMs, { strykerMultiplier: 1.5, maxStrykerMs: 5000 });
}

function rustWorkloadSize(normal: number, stryker: number): number {
  return isUnderStryker() ? stryker : normal;
}
