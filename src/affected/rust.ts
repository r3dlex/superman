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

const CARGO_METADATA = "cargo metadata --format-version 1 --locked";
const MAX_CARGO_OUTPUT_BYTES = 16 * 1024 * 1024;

type Crate = { id: string; name: string; spec: string; dir: string; files: string[] };

type CargoGraph = ResolvedGraph & {
  crates: Crate[];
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

const OPAQUE_MEMBER_TARGETS: readonly { kind: string; reason: string }[] = [
  { kind: "custom-build", reason: "has a build script, whose inputs cargo metadata does not show" },
  { kind: "proc-macro", reason: "is a proc macro, whose expansion may read inputs cargo metadata does not show" },
];

function memberTargetTriggers(pkg: CargoPackage, workspaceRoot: string): ProviderForceFullTrigger[] {
  return pkg.targets.flatMap((target) =>
    OPAQUE_MEMBER_TARGETS.filter((opaque) => target.kind.includes(opaque.kind)).map((opaque) => ({
      file: posix.relative(workspaceRoot, target.src_path),
      reason: `workspace member ${pkg.name} ${opaque.reason}`,
    })),
  );
}

const CRATES_IO = "registry+https://github.com/rust-lang/crates.io-index";

const INPUT_FREE_PROC_MACROS: readonly string[] = ["serde_derive", "thiserror-impl"];

function dependencyMacroTriggers(pkg: CargoPackage): ProviderForceFullTrigger[] {
  if (!isProcMacro(pkg) || (INPUT_FREE_PROC_MACROS.includes(pkg.name) && pkg.source === CRATES_IO)) return [];
  return [
    {
      reason: `dependency ${specOf(pkg)} is a proc macro off the reviewed input-free list, so its expansion may read inputs cargo metadata does not show`,
    },
  ];
}

function pathDependencyBuildTriggers(pkg: CargoPackage, workspaceRoot: string): ProviderForceFullTrigger[] {
  if (pkg.source !== null) return [];
  return pkg.targets
    .filter((target) => target.kind.includes("custom-build"))
    .map((target) => ({
      file: posix.relative(workspaceRoot, target.src_path),
      reason: `path dependency ${specOf(pkg)} has a build script, whose inputs cargo metadata does not show`,
    }));
}

function pushDependent(dependents: Map<string, string[]>, target: string, from: string): void {
  const list = dependents.get(target) ?? [];
  list.push(from);
  dependents.set(target, list);
}

const longestManifestDirFirst = (left: Crate, right: Crate): number => right.dir.length - left.dir.length;

function parseCargoGraph(stdout: string): CargoGraph {
  const metadata = JSON.parse(stdout) as CargoMetadata;
  if (!metadata.resolve) throw new Error("cargo metadata reported no resolve graph");
  const packages = new Map(metadata.packages.map((pkg) => [pkg.id, pkg]));
  const members = metadata.workspace_members.map((id) => packages.get(id) as CargoPackage);
  const crates = members.map((pkg) => {
    const dir = posix.relative(metadata.workspace_root, posix.dirname(pkg.manifest_path));
    return { id: pkg.id, name: pkg.name, spec: specOf(pkg), dir, files: [] };
  });
  const dependents = new Map<string, string[]>();
  for (const node of metadata.resolve.nodes) {
    for (const dep of node.deps) pushDependent(dependents, dep.pkg, node.id);
  }
  crates.sort(longestManifestDirFirst);
  return {
    crates,
    packages,
    nodes: new Map(metadata.resolve.nodes.map((node) => [node.id, node])),
    dependents,
    triggers: [
      ...members.flatMap((pkg) => memberTargetTriggers(pkg, metadata.workspace_root)),
      ...metadata.packages
        .filter((pkg) => !metadata.workspace_members.includes(pkg.id))
        .flatMap((pkg) => [
          ...dependencyMacroTriggers(pkg),
          ...pathDependencyBuildTriggers(pkg, metadata.workspace_root),
        ]),
    ],
  };
}

function ownerOf(path: string, crates: readonly Crate[]): Crate | undefined {
  return crates.find((crate) => path.startsWith(crate.dir === "" ? "" : `${crate.dir}/`));
}

const SOURCE_INPUT =
  /(?:include(?:_str|_bytes)?!\s*[([{]|#\[\s*path\s*=|#\[\s*cfg_attr\s*\([^\]]*?path\s*=)([^)\]}]*)/gu;

const PLAIN_LITERAL = /^"([^"\\]*)"$/u;

function insideCrate(absolute: string, owner: Crate, crates: readonly Crate[]): boolean {
  return ownerOf(posix.relative("/", absolute), crates) === owner;
}

function inputsOutsideCrate(file: string, owner: Crate, crates: readonly Crate[], source: string): string[] {
  return [...source.matchAll(SOURCE_INPUT)]
    .map((match) => (match[1] as string).trim())
    .filter((arg) => {
      const literal = PLAIN_LITERAL.exec(arg)?.[1];
      return literal === undefined || !insideCrate(posix.resolve("/", posix.dirname(file), literal), owner, crates);
    });
}

const INDEX_REVISION = "";

async function hiddenInputTriggers(
  input: AffectedProviderInput,
  crates: readonly Crate[],
): Promise<ProviderForceFullTrigger[]> {
  const revision = input.repo.staged ? INDEX_REVISION : input.head;
  const triggers: ProviderForceFullTrigger[] = [];
  for (const file of input.repo.candidateFiles.filter((path) => path.endsWith(".rs"))) {
    const owner = ownerOf(file, crates);
    if (!owner) continue;
    const source = await input.repo.readBlob(revision, file);
    if (source === undefined) throw new Error(`cannot read ${file} to scan its inputs`);
    for (const arg of inputsOutsideCrate(file, owner, crates, source)) {
      triggers.push({ file, reason: `${file} reads ${arg}, which is not a literal path inside crate ${owner.name}` });
    }
  }
  return triggers;
}

const ALL_TARGETS = "--all-targets";

const CARRIED_VERBATIM_FLAGS: readonly string[] = ["--release", "--locked", "--frozen", "--offline", ALL_TARGETS];
const CARRIED_VERBATIM_FLAG_PREFIXES: readonly string[] = ["--target=", "--profile="];

const WORKSPACE_SELECTION_FLAGS: readonly string[] = ["--workspace", "--all"];

type GateRule = { name: string; subcommand: string; requiresAllTargets: boolean };
const TEST_GATE: GateRule = { name: "test", subcommand: "test", requiresAllTargets: false };
const CHECK_GATE: GateRule = { name: "typecheck", subcommand: "check", requiresAllTargets: true };

function gateFlags(rule: GateRule, gate: readonly string[]): { flags: string[]; problems: string[] } {
  const cannot = (what: string) => [
    `the configured full ${rule.name} command ${what}, which a per-crate cargo ${rule.subcommand} cannot reproduce`,
  ];
  if (gate[0] !== "cargo") return { flags: [], problems: cannot(`runs ${gate[0]}, not cargo`) };
  if (gate[1] !== rule.subcommand) return { flags: [], problems: cannot(`runs cargo ${gate[1]}`) };
  const flags = gate.slice(2).filter((flag) => !WORKSPACE_SELECTION_FLAGS.includes(flag));
  const foreign = flags.filter(
    (flag) =>
      !CARRIED_VERBATIM_FLAGS.includes(flag) &&
      !CARRIED_VERBATIM_FLAG_PREFIXES.some((prefix) => flag.startsWith(prefix)),
  );
  const noWorkspace = gate.some((flag) => WORKSPACE_SELECTION_FLAGS.includes(flag))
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

function targetId(name: string): string {
  return `rust:${name}`;
}

function runCargo(argv: readonly string[], input: AffectedProviderInput): Promise<string> {
  return execText(
    argv,
    { cwd: input.repo.root, env: input.repo.env, maxBytes: MAX_CARGO_OUTPUT_BYTES },
    input.repo.host,
  );
}

async function evaluateRust(input: AffectedProviderInput): Promise<ProviderOutput> {
  const toolVersion = (await runCargo(["cargo", "--version"], input)).trim();
  const graph = parseCargoGraph(await runCargo(CARGO_METADATA.split(" "), input));
  const memberManifests = new Set(
    graph.crates.map((crate) => (crate.dir === "" ? "Cargo.toml" : `${crate.dir}/Cargo.toml`)),
  );
  const foreignManifests = input.repo.candidateFiles.filter(
    (path) => posix.basename(path) === "Cargo.toml" && path !== "Cargo.toml" && !memberManifests.has(path),
  );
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
    typecheckGraph:
      claimed.length > 0 && checkGate.problems.length > 0
        ? { status: "unavailable", reason: checkGate.problems.join("; ") }
        : { status: "verified", reason: CARGO_METADATA },
    toolVersion,
    forceFullTriggers: [
      ...(claimed.length > 0
        ? [
            ...[...selected.keys()].flatMap((id) => featureTriggers(id, graph)),
            ...testGate.problems.map((reason) => ({ reason })),
          ]
        : []),
      ...graph.triggers,
      ...foreignManifests.map((file) => ({
        file,
        reason: `${file} is a Cargo manifest outside every workspace member, so its packages are not in the selected graph`,
      })),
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
