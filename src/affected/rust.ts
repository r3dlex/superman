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
import { execText } from "../exec.ts";
import { expandChangedPaths, repositoryFiles, tagSuffix } from "./changedPaths.ts";
import type { AffectedProvider, AffectedProviderInput, ProviderOutput, ProviderTarget } from "./types.ts";

/**
 * The graph evidence: the argv the provider runs and the reason a verified
 * typecheck graph cites. `--locked` keeps the read-only command from writing
 * Cargo.lock (spec §5.2); a missing or stale lock fails it, forcing full selection.
 */
const CARGO_METADATA = "cargo metadata --format-version 1 --locked";
const MAX_METADATA_BYTES = 16 * 1024 * 1024;

/** A workspace member; `spec` is its `name@version` package spec, which no same-named dependency makes ambiguous. */
type Crate = { id: string; name: string; spec: string; dir: string; files: string[] };

type Dependent = { id: string; kinds: string[] };

/** A conservative refusal: workspace evidence the per-crate commands cannot honour (spec §5.7). */
type Refusal = { reason: string; file?: string };

type CargoGraph = {
  crates: Crate[];
  names: Map<string, string>;
  dependents: Map<string, Dependent[]>;
  refusals: Refusal[];
};

type CargoPackage = {
  id: string;
  name: string;
  version: string;
  source: string | null;
  manifest_path: string;
  targets: { kind: string[]; src_path: string }[];
  dependencies: { path?: string; features: string[]; uses_default_features: boolean }[];
};

type CargoMetadata = {
  workspace_root: string;
  workspace_members: string[];
  packages: CargoPackage[];
  resolve: { nodes: { id: string; deps: { pkg: string; dep_kinds: { kind: string | null }[] }[] }[] } | null;
};

/**
 * A member asking another member for non-default features forces full
 * selection: cargo unifies features across the whole workspace run, so a
 * per-crate run builds that member with other features than the full run.
 */
function featureRefusals(pkg: CargoPackage, memberByDir: ReadonlyMap<string | undefined, string>): Refusal[] {
  return pkg.dependencies.flatMap((dep) => {
    const member = memberByDir.get(dep.path);
    if (!member || (dep.features.length === 0 && dep.uses_default_features)) return [];
    return [
      {
        reason: `workspace member ${pkg.name} requests non-default features of member ${member}, so per-crate commands cannot match the full run's feature unification`,
      },
    ];
  });
}

/**
 * A member's build script forces full selection: it may read any file or
 * environment input, and cargo metadata cannot show which.
 */
function buildScriptRefusals(pkg: CargoPackage, workspaceRoot: string): Refusal[] {
  return pkg.targets
    .filter((target) => target.kind.includes("custom-build"))
    .map((target) => ({
      file: posix.relative(workspaceRoot, target.src_path),
      reason: `workspace member ${pkg.name} has a build script, whose inputs cargo metadata does not show`,
    }));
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
 * A proc macro forces full selection, as a build script does: its expansion
 * may read any file or environment input. A crates.io macro on the reviewed
 * input-free list is the one exception.
 */
function procMacroRefusals(pkg: CargoPackage, member: boolean, workspaceRoot: string): Refusal[] {
  return pkg.targets
    .filter((target) => target.kind.includes("proc-macro"))
    .flatMap((target) => {
      if (member) {
        return [
          {
            file: posix.relative(workspaceRoot, target.src_path),
            reason: `workspace member ${pkg.name} is a proc macro, whose expansion may read inputs cargo metadata does not show`,
          },
        ];
      }
      if (INPUT_FREE_PROC_MACROS.includes(pkg.name) && pkg.source === CRATES_IO) return [];
      return [
        {
          reason: `dependency ${pkg.name}@${pkg.version} is a proc macro off the reviewed input-free list, so its expansion may read inputs cargo metadata does not show`,
        },
      ];
    });
}

function parseCargoGraph(stdout: string): CargoGraph {
  const metadata = JSON.parse(stdout) as CargoMetadata;
  if (!metadata.resolve) throw new Error("cargo metadata reported no resolve graph");
  const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const members = metadata.workspace_members.map((id) => packages.get(id) as CargoPackage);
  const memberByDir = new Map<string | undefined, string>(
    members.map((pkg) => [posix.dirname(pkg.manifest_path), pkg.name]),
  );
  const crates = members.map((pkg) => {
    const dir = posix.relative(metadata.workspace_root, posix.dirname(pkg.manifest_path));
    return { id: pkg.id, name: pkg.name, spec: `${pkg.name}@${pkg.version}`, dir, files: [] };
  });
  // Every resolved package has an entry, so a lookup of an unknown id fails loudly instead of selecting nothing.
  const dependents = new Map<string, Dependent[]>(metadata.resolve.nodes.map((node) => [node.id, []]));
  for (const node of metadata.resolve.nodes) {
    for (const dep of node.deps) {
      const kinds = dep.dep_kinds.map((entry) => entry.kind ?? "normal");
      (dependents.get(dep.pkg) as Dependent[]).push({ id: node.id, kinds });
    }
  }
  // Deepest manifest directory first, so the first containing crate is the longest prefix.
  crates.sort((left, right) => right.dir.length - left.dir.length);
  return {
    crates,
    names: new Map(metadata.packages.map((pkg) => [pkg.id, pkg.name])),
    dependents,
    refusals: [
      ...members.flatMap((pkg) => [
        ...featureRefusals(pkg, memberByDir),
        ...buildScriptRefusals(pkg, metadata.workspace_root),
      ]),
      ...metadata.packages.flatMap((pkg) =>
        procMacroRefusals(pkg, metadata.workspace_members.includes(pkg.id), metadata.workspace_root),
      ),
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

async function hiddenInputRefusals(input: AffectedProviderInput, crates: readonly Crate[]): Promise<Refusal[]> {
  // A staged diff reads the index, whose blobs `git show :<path>` names with the empty revision.
  const revision = input.repo.staged ? "" : input.head;
  const refusals: Refusal[] = [];
  // One blob at a time: a workspace of thousands of sources must not spawn thousands of git processes at once.
  for (const file of input.repo.candidateFiles.filter((path) => path.endsWith(".rs"))) {
    const owner = ownerOf(file, crates);
    if (!owner) continue;
    const source = await input.repo.readBlob(revision, file);
    if (source === undefined) throw new Error(`cannot read ${file} to scan its inputs`);
    for (const arg of hiddenInputs(file, owner, crates, source)) {
      refusals.push({ file, reason: `${file} reads ${arg}, which is not a literal path inside crate ${owner.name}` });
    }
  }
  return refusals;
}

/** The owner crate and every reverse dependent reached from it, each with the chain of crates that reached it. */
function reverseClosure(owner: Crate, graph: CargoGraph): Map<string, string> {
  const reached = new Map<string, string>([[owner.id, `rust:${owner.name}`]]);
  let frontier = [owner.id];
  graph.names.forEach(() => {
    const next: string[] = [];
    for (const id of frontier) {
      for (const dependent of graph.dependents.get(id) as Dependent[]) {
        if (reached.has(dependent.id)) continue;
        reached.set(
          dependent.id,
          `${reached.get(id)} → rust:${graph.names.get(dependent.id)} [${dependent.kinds.join(", ")}]`,
        );
        next.push(dependent.id);
      }
    }
    frontier = next;
  });
  return reached;
}

/** Flags a per-crate run repeats verbatim: they fix the profile, target or lockfile policy, never the packages or features. */
const CARRIED_FLAGS: readonly string[] = ["--release", "--locked", "--frozen", "--offline", "--all-targets"];
const CARRIED_FLAG_PREFIXES: readonly string[] = ["--target=", "--profile="];

/** Flags selecting the whole workspace, which `-p <spec>` replaces. */
const WORKSPACE_FLAGS: readonly string[] = ["--workspace", "--all"];

/**
 * The flags of a configured full gate that a per-crate `cargo <sub>` run
 * repeats. A gate that is not a cargo command leaves the plain per-crate argv;
 * a cargo gate running another subcommand, or passing a flag a per-crate run
 * cannot reproduce (features, package selection, test arguments), forces full.
 */
function gateFlags(name: string, gate: readonly string[], sub: string): { flags: string[]; refusals: Refusal[] } {
  if (gate[0] !== "cargo") return { flags: [], refusals: [] };
  const cannot = (what: string) => [
    { reason: `the configured full ${name} command ${what}, which a per-crate cargo ${sub} cannot reproduce` },
  ];
  if (gate[1] !== sub) return { flags: [], refusals: cannot(`runs cargo ${gate[1]}`) };
  const flags = gate.slice(2).filter((flag) => !WORKSPACE_FLAGS.includes(flag));
  const foreign = flags.filter(
    (flag) => !CARRIED_FLAGS.includes(flag) && !CARRIED_FLAG_PREFIXES.some((prefix) => flag.startsWith(prefix)),
  );
  return { flags, refusals: foreign.flatMap((flag) => cannot(`passes ${flag}`)) };
}

async function evaluateRust(input: AffectedProviderInput): Promise<ProviderOutput> {
  const stdout = await execText(
    CARGO_METADATA.split(" "),
    { cwd: input.repo.root, env: input.repo.env, maxBytes: MAX_METADATA_BYTES },
    input.repo.host,
  );
  const graph = parseCargoGraph(stdout);
  const testGate = gateFlags("test", input.repo.config.gates.test, "test");
  const checkGate = gateFlags("typecheck", input.repo.config.gates.typecheck, "check");
  const touches = expandChangedPaths(input.changed);
  for (const file of repositoryFiles(input.repo, touches)) {
    ownerOf(file, graph.crates)?.files.push(file);
  }
  const claimed: string[] = [];
  const selected = new Map<string, Set<string>>();
  for (const { path, tag } of touches) {
    const owner = ownerOf(path, graph.crates);
    if (!owner) continue;
    claimed.push(path);
    for (const [id, chain] of reverseClosure(owner, graph)) {
      const reason = `${path} → ${chain} (${id === owner.id ? "crate" : "reverse-dependency"}${tagSuffix(tag)})`;
      selected.set(id, new Set([...(selected.get(id) ?? []), reason]));
    }
  }
  const targets = graph.crates.flatMap((crate): ProviderTarget[] => {
    const reasons = selected.get(crate.id);
    if (!reasons) return [];
    return [
      {
        id: `rust:${crate.name}`,
        files: crate.files,
        reasons: [...reasons],
        commands: {
          test: ["cargo", "test", "-p", crate.spec, ...testGate.flags],
          typecheck: [
            "cargo",
            "check",
            "-p",
            crate.spec,
            ...checkGate.flags,
            // A complete-crate check covers every target, once.
            ...(checkGate.flags.includes("--all-targets") ? [] : ["--all-targets"]),
          ],
        },
      },
    ];
  });
  return {
    targets,
    claimed,
    precision: "package",
    confidence: "exact",
    typecheckGraph: { status: "verified", reason: CARGO_METADATA },
    // Workspace-wide refusals bind only a change some member claims.
    forceFull:
      claimed.length > 0
        ? [
            ...graph.refusals,
            ...testGate.refusals,
            ...checkGate.refusals,
            ...(await hiddenInputRefusals(input, graph.crates)),
          ]
        : [],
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
