/**
 * Rust affected provider (spec §5.7, ADR 0010). Detected by a root
 * `Cargo.toml`, it reads the workspace package graph from
 * `cargo metadata --format-version 1 --locked` through src/exec.ts (SUP-002). A changed
 * file belongs to the workspace member whose manifest directory contains it;
 * that crate and its reverse dependents (normal, dev and build edges) are
 * selected, each tested with `cargo test -p <crate>` and typechecked as a
 * complete crate with `cargo check -p <crate> --all-targets`.
 */
import { posix } from "node:path";
import { typecheckArgvs } from "../config.ts";
import { execText } from "../exec.ts";
import { expandChangedPaths, repositoryFiles, tagSuffix } from "./changedPaths.ts";
import { walkDependents } from "./dependents.ts";
import {
  type FeatureNode,
  type FeaturePackage,
  featureTriggers,
  isProcMacro,
  lookups,
  type ResolvedGraph,
  specOf,
} from "./rustFeatures.ts";
import type {
  AffectedProvider,
  AffectedProviderInput,
  ProviderForceFullTrigger,
  ProviderOutput,
  ProviderTarget,
} from "./types.ts";

/**
 * The graph evidence: the argv the provider runs and the reason a verified
 * typecheck graph cites. `--locked` keeps the read-only command from writing
 * Cargo.lock (spec §5.2); a missing or stale lock fails it, forcing full selection.
 */
const CARGO_METADATA = "cargo metadata --format-version 1 --locked";
const MAX_CARGO_OUTPUT_BYTES = 16 * 1024 * 1024;

/** A workspace member; `spec` is its `name@version` package spec, which no same-named dependency makes ambiguous. */
type Crate = { id: string; name: string; spec: string; dir: string; files: string[] };

type CargoGraph = ResolvedGraph & {
  crates: Crate[];
  /** Each resolved package's direct dependents, over normal, dev and build edges alike. */
  dependents: Map<string, string[]>;
  triggers: ProviderForceFullTrigger[];
};

type CargoPackage = Omit<FeaturePackage, "targets"> & {
  source: string | null;
  manifest_path: string;
  targets: { kind: string[]; src_path: string }[];
};

type CargoMetadata = {
  workspace_root: string;
  workspace_members: string[];
  packages: CargoPackage[];
  resolve: { nodes: FeatureNode[] } | null;
};

/**
 * Member target kinds whose inputs cargo metadata cannot show: a build script
 * may read any file or environment input, and so may a proc macro's expansion.
 */
const OPAQUE_MEMBER_TARGETS: readonly { kind: string; what: string }[] = [
  { kind: "custom-build", what: "has a build script, whose inputs cargo metadata does not show" },
  { kind: "proc-macro", what: "is a proc macro, whose expansion may read inputs cargo metadata does not show" },
];

/** A member target of an opaque kind forces full selection. */
function memberTargetTriggers(pkg: CargoPackage, workspaceRoot: string): ProviderForceFullTrigger[] {
  return pkg.targets.flatMap((target) =>
    OPAQUE_MEMBER_TARGETS.filter((opaque) => target.kind.includes(opaque.kind)).map((opaque) => ({
      file: posix.relative(workspaceRoot, target.src_path),
      reason: `workspace member ${pkg.name} ${opaque.what}`,
    })),
  );
}

/** The crates.io source id cargo metadata reports for every crates.io package. */
const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

/**
 * crates.io proc macros reviewed to read no input but their own tokens: in
 * serde_derive 1.0.229 (Serialize/Deserialize derives) and thiserror-impl
 * 2.0.18 (Error derive) no source touches the filesystem, the environment or a
 * process, neither has a build script, and their only env! is their own
 * CARGO_PKG_VERSION_PATCH.
 */
const INPUT_FREE_PROC_MACROS: readonly string[] = ["serde_derive", "thiserror-impl"];

/**
 * A dependency's proc macro forces full selection, as a member's does: its
 * expansion may read any file or environment input. A crates.io macro on the
 * reviewed input-free list is the one exception.
 */
function dependencyMacroTriggers(pkg: CargoPackage): ProviderForceFullTrigger[] {
  if (!isProcMacro(pkg) || (INPUT_FREE_PROC_MACROS.includes(pkg.name) && pkg.source === CRATES_IO)) return [];
  return [
    {
      reason: `dependency ${specOf(pkg)} is a proc macro off the reviewed input-free list, so its expansion may read inputs cargo metadata does not show`,
    },
  ];
}

function parseCargoGraph(stdout: string): CargoGraph {
  const metadata = JSON.parse(stdout) as CargoMetadata;
  if (!metadata.resolve) throw new Error("cargo metadata reported no resolve graph");
  const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const members = metadata.workspace_members.map((id) => packages.get(id) as CargoPackage);
  const crates = members.map((pkg) => {
    const dir = posix.relative(metadata.workspace_root, posix.dirname(pkg.manifest_path));
    return { id: pkg.id, name: pkg.name, spec: specOf(pkg), dir, files: [] };
  });
  // Every resolved package has an entry, so every resolved edge has a list to join.
  const dependents = new Map<string, string[]>(metadata.resolve.nodes.map((node) => [node.id, []]));
  for (const node of metadata.resolve.nodes) {
    for (const dep of node.deps) (dependents.get(dep.pkg) as string[]).push(node.id);
  }
  // Deepest manifest directory first, so the first containing crate is the longest prefix.
  crates.sort((left, right) => right.dir.length - left.dir.length);
  return {
    crates,
    packages,
    nodes: new Map(metadata.resolve.nodes.map((node) => [node.id, node])),
    dependents,
    triggers: [
      ...members.flatMap((pkg) => memberTargetTriggers(pkg, metadata.workspace_root)),
      ...metadata.packages
        .filter((pkg) => !metadata.workspace_members.includes(pkg.id))
        .flatMap(dependencyMacroTriggers),
    ],
  };
}

function ownerOf(path: string, crates: readonly Crate[]): Crate | undefined {
  return crates.find((crate) => path.startsWith(`${crate.dir}/`));
}

/**
 * An `include!`, `include_str!` or `include_bytes!` call in any delimiter, or a
 * `path = ...` attribute, plain or inside `#[cfg_attr(...)]`, and its argument text.
 */
const SOURCE_INPUT =
  /(?:include(?:_str|_bytes)?!\s*[([{]|#\[\s*path\s*=|#\[\s*cfg_attr\s*\([^\]]*?path\s*=)([^)\]}]*)/gu;

/** One plain string literal without escapes, so its text is the path. */
const PLAIN_LITERAL = /^"([^"\\]*)"$/u;

/**
 * The input arguments of one member source that are not a plain literal path
 * inside its crate. Such an input can change without any change to the crate,
 * so it forces full selection. The scan is textual: a comment or string that
 * looks like one also counts, which only over-selects.
 */
function hiddenInputs(file: string, owner: Crate, crates: readonly Crate[], source: string): string[] {
  return [...source.matchAll(SOURCE_INPUT)]
    .map((match) => (match[1] as string).trim())
    .filter((arg) => {
      const literal = PLAIN_LITERAL.exec(arg)?.[1];
      // Inside means owned by the same crate, so a nested member's directory is outside its parent.
      return (
        literal === undefined ||
        ownerOf(posix.relative("/", posix.resolve("/", posix.dirname(file), literal)), crates) !== owner
      );
    });
}

async function hiddenInputTriggers(
  input: AffectedProviderInput,
  crates: readonly Crate[],
): Promise<ProviderForceFullTrigger[]> {
  // A staged diff reads the index, whose blobs `git show :<path>` names with the empty revision.
  const revision = input.repo.staged ? "" : input.head;
  const triggers: ProviderForceFullTrigger[] = [];
  // One blob at a time: a workspace of thousands of sources must not spawn thousands of git processes at once.
  for (const file of input.repo.candidateFiles.filter((path) => path.endsWith(".rs"))) {
    const owner = ownerOf(file, crates);
    if (!owner) continue;
    const source = await input.repo.readBlob(revision, file);
    if (source === undefined) throw new Error(`cannot read ${file} to scan its inputs`);
    for (const arg of hiddenInputs(file, owner, crates, source)) {
      triggers.push({ file, reason: `${file} reads ${arg}, which is not a literal path inside crate ${owner.name}` });
    }
  }
  return triggers;
}

/** The flag building every target of a package, its tests and their dev-dependencies included. */
const ALL_TARGETS = "--all-targets";

/** Flags a per-crate run repeats verbatim: they fix the profile, target or lockfile policy, never the packages or features. */
const CARRIED_FLAGS: readonly string[] = ["--release", "--locked", "--frozen", "--offline", ALL_TARGETS];
const CARRIED_FLAG_PREFIXES: readonly string[] = ["--target=", "--profile="];

/** Flags selecting the whole workspace, which `-p <spec>` replaces. */
const WORKSPACE_FLAGS: readonly string[] = ["--workspace", "--all"];

/**
 * A configured full gate the per-crate commands stand in for: its name in the
 * config, the cargo subcommand a per-crate run uses, and whether the gate must
 * build every target. A check must, because the features cargo metadata
 * unifies count dev-dependencies, which only the test targets build.
 */
type GateRule = { name: string; subcommand: string; requiresAllTargets: boolean };
const TEST_GATE: GateRule = { name: "test", subcommand: "test", requiresAllTargets: false };
const CHECK_GATE: GateRule = { name: "typecheck", subcommand: "check", requiresAllTargets: true };

/**
 * The flags of a configured full gate that a per-crate `cargo <subcommand>`
 * run repeats, and why a per-crate run cannot stand in for the gate. Only a
 * plain `cargo <subcommand> --workspace` gate can: any other program (an
 * absolute cargo path, `env`, a task runner), subcommand, package selection
 * (no --workspace builds the root package or the default members), or flag a
 * per-crate run cannot reproduce (features, test arguments) cannot.
 */
function gateFlags(rule: GateRule, gate: readonly string[]): { flags: string[]; problems: string[] } {
  const cannot = (what: string) => [
    `the configured full ${rule.name} command ${what}, which a per-crate cargo ${rule.subcommand} cannot reproduce`,
  ];
  if (gate[0] !== "cargo") return { flags: [], problems: cannot(`runs ${gate[0]}, not cargo`) };
  if (gate[1] !== rule.subcommand) return { flags: [], problems: cannot(`runs cargo ${gate[1]}`) };
  const flags = gate.slice(2).filter((flag) => !WORKSPACE_FLAGS.includes(flag));
  const foreign = flags.filter(
    (flag) => !CARRIED_FLAGS.includes(flag) && !CARRIED_FLAG_PREFIXES.some((prefix) => flag.startsWith(prefix)),
  );
  const noWorkspace = gate.some((flag) => WORKSPACE_FLAGS.includes(flag))
    ? []
    : cannot("builds the root package or the default members (no --workspace)");
  const noAllTargets =
    rule.requiresAllTargets && !flags.includes(ALL_TARGETS)
      ? cannot(`builds no dev-dependency targets (no ${ALL_TARGETS})`)
      : [];
  return {
    flags,
    problems: [...noWorkspace, ...noAllTargets, ...foreign.flatMap((flag) => cannot(`passes ${flag}`))],
  };
}

/** The selection target id of a package, by its name. */
function targetId(name: string): string {
  return `rust:${name}`;
}

/** A cargo run in the repository root; a failing run throws, which the model records as a provider error. */
function cargo(argv: readonly string[], input: AffectedProviderInput): Promise<string> {
  return execText(
    argv,
    { cwd: input.repo.root, env: input.repo.env, maxBytes: MAX_CARGO_OUTPUT_BYTES },
    input.repo.host,
  );
}

async function evaluateRust(input: AffectedProviderInput): Promise<ProviderOutput> {
  // The receipt names the cargo that produced the graph (spec §5.7).
  const toolVersion = (await cargo(["cargo", "--version"], input)).trim();
  const graph = parseCargoGraph(await cargo(CARGO_METADATA.split(" "), input));
  const testGate = gateFlags(TEST_GATE, input.repo.config.gates.test);
  const checkCommands = typecheckArgvs(input.repo.config.gates.typecheck);
  const checkGate =
    checkCommands.length === 1
      ? gateFlags(CHECK_GATE, checkCommands[0])
      : {
          flags: [],
          problems: [
            `the configured full typecheck runs ${checkCommands.length} commands, which a per-crate cargo check cannot reproduce`,
          ],
        };
  const touches = expandChangedPaths(input.changed);
  for (const file of repositoryFiles(input.repo, touches)) {
    ownerOf(file, graph.crates)?.files.push(file);
  }
  const claimed: string[] = [];
  const selected = new Map<string, Set<string>>();
  const { pkg } = lookups(graph);
  const label = (id: string) => targetId(pkg(id).name);
  for (const { path, tag } of touches) {
    const owner = ownerOf(path, graph.crates);
    if (!owner) continue;
    claimed.push(path);
    for (const [id, chain] of walkDependents(owner.id, graph.dependents, label)) {
      const reason = `${path} → ${chain} (${id === owner.id ? "crate" : "reverse-dependency"}${tagSuffix(tag)})`;
      selected.set(id, new Set([...(selected.get(id) ?? []), reason]));
    }
  }
  const targets = graph.crates.flatMap((crate): ProviderTarget[] => {
    const reasons = selected.get(crate.id);
    if (!reasons) return [];
    return [
      {
        id: targetId(crate.name),
        files: crate.files,
        reasons: [...reasons],
        commands: {
          test: ["cargo", "test", "-p", crate.spec, ...testGate.flags],
          // A per-crate check stands in only for a check gate it can reproduce.
          ...(checkGate.problems.length > 0
            ? {}
            : { typecheck: ["cargo", "check", "-p", crate.spec, ...checkGate.flags] }),
        },
      },
    ];
  });
  return {
    targets,
    claimed,
    precision: "package",
    confidence: "exact",
    // For a claimed change, a check that cannot stand in for the configured typecheck leaves the compiler scope
    // unverified, so the full typecheck runs while test selection stays narrowed (spec §5.7 step 3).
    typecheckGraph:
      claimed.length > 0 && checkGate.problems.length > 0
        ? { status: "unavailable", reason: checkGate.problems.join("; ") }
        : { status: "verified", reason: CARGO_METADATA },
    toolVersion,
    forceFullTriggers: [
      // The narrowed commands' own triggers bind only a change some member claims.
      ...(claimed.length > 0
        ? [
            ...[...selected.keys()].flatMap((id) => featureTriggers(id, graph)),
            ...testGate.problems.map((reason) => ({ reason })),
          ]
        : []),
      // Unknown inputs bind every change: a build script, a proc macro or an included file may read a file
      // outside every member, or under affected.ignore.
      ...graph.triggers,
      ...(await hiddenInputTriggers(input, graph.crates)),
    ],
  };
}

export function createRustProvider(): AffectedProvider {
  return {
    id: "rust",
    async detect(repo) {
      return repo.candidateFiles.includes("Cargo.toml");
    },
    affected: evaluateRust,
  };
}
