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

type Crate = {
  id: string;
  name: string;
  spec: string;
  dir: string;
  member: boolean;
  local: boolean;
  files: string[];
};

type CargoGraph = ResolvedGraph & {
  crates: Crate[];
  dependents: Map<string, string[]>;
  triggers: ProviderForceFullTrigger[];
};

type CargoPackage = Omit<FeaturePackage, "targets"> & {
  source: string | null;
  manifest_path: string;
  targets: { kind: string[]; name: string; src_path: string }[];
};

type CargoMetadata = {
  workspace_root: string;
  workspace_members: string[];
  packages: CargoPackage[];
  resolve: { nodes: FeatureNode[] } | null;
};

const OPAQUE_LOCAL_TARGETS: readonly { kind: string; what: string }[] = [
  { kind: "custom-build", what: "has a build script, whose inputs cargo metadata does not show" },
  { kind: "proc-macro", what: "is a proc macro, whose expansion may read inputs cargo metadata does not show" },
];

function localTargetTriggers(
  pkg: CargoPackage,
  member: boolean,
  crates: readonly Crate[],
  workspaceRoot: string,
): ProviderForceFullTrigger[] {
  const role = member ? "workspace member" : "local package";
  return pkg.targets.flatMap((target) => {
    const file = posix.relative(workspaceRoot, target.src_path);
    const triggers = OPAQUE_LOCAL_TARGETS.filter((kind) => target.kind.includes(kind.kind)).map((kind) => ({
      file,
      reason: `${role} ${pkg.name} ${kind.what}`,
    }));
    if (ownerOf(file, crates)?.id !== pkg.id) {
      triggers.push({
        file,
        reason: `crate ${pkg.name} builds its ${target.kind.join(", ")} target ${target.name} from ${file}, outside its package directory`,
      });
    } else if (!file.endsWith(".rs")) {
      triggers.push({
        file,
        reason: `crate ${pkg.name} builds its ${target.kind.join(", ")} target ${target.name} from ${file}, which this scan does not read`,
      });
    }
    return triggers;
  });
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
  const isMember = (pkg: CargoPackage) => metadata.workspace_members.includes(pkg.id);
  const crates = metadata.packages.map((pkg) => {
    const dir = posix.relative(metadata.workspace_root, posix.dirname(pkg.manifest_path));
    return {
      id: pkg.id,
      name: pkg.name,
      spec: specOf(pkg),
      dir,
      member: isMember(pkg),
      local: pkg.source === null,
      files: [],
    };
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
      ...metadata.packages
        .filter((pkg) => pkg.source === null)
        .flatMap((pkg) => localTargetTriggers(pkg, isMember(pkg), crates, metadata.workspace_root)),
      ...metadata.packages.filter((pkg) => pkg.source !== null).flatMap(dependencyMacroTriggers),
    ],
  };
}

function ownerOf(path: string, crates: readonly Crate[]): Crate | undefined {
  if (path === ".." || path.startsWith("../")) return undefined;
  return crates.find((crate) => crate.dir === "" || path.startsWith(`${crate.dir}/`));
}

const PLAIN_LITERAL = /^"([^"\\]*)"$/u;

type Scanned = { file: string; owner: Crate; crates: readonly Crate[] };

function readReasons({ file, owner, crates }: Scanned, argument: string, code: boolean): string[] {
  const arg = argument.trim();
  const literal = PLAIN_LITERAL.exec(arg)?.[1];
  const outside = [`${file} reads ${arg}, which is not a literal path inside crate ${owner.name}`];
  if (literal === undefined || posix.isAbsolute(literal)) return outside;
  const path = posix.join(posix.dirname(file), literal);
  if (ownerOf(path, crates) !== owner) return outside;
  return code && !literal.endsWith(".rs") ? [`${file} includes ${arg} as code, which this scan does not read`] : [];
}

function consumeTrivia(source: string, index: number): number {
  const piece = /\s|\/\*[\s\S]*?\*\/|\/\/.*/uy;
  piece.lastIndex = index;
  let pos = index;
  for (let match = piece.exec(source); match !== null; match = piece.exec(source)) {
    pos += match[0].length;
  }
  return pos;
}

function includeCallArgument(source: string, afterName: number): string | undefined {
  const bang = consumeTrivia(source, afterName);
  if (source[bang] !== "!") return undefined;
  const open = consumeTrivia(source, bang + 1);
  const opener = source[open];
  if (opener !== "(" && opener !== "[" && opener !== "{") return undefined;
  const tail = source.slice(open + 1);
  const close = tail.search(/[)\]}]/u);
  return close === -1 ? undefined : tail.slice(0, close);
}

function attributeBody(source: string, start: number): string | undefined {
  const token = /r(#*)"[\s\S]*?"\1|"(?:\\[\s\S]|[^"\\])*"|'(?:\\.|[^'\\])'|\/\*[\s\S]*?\*\/|\/\/.*|\[|\]/gu;
  token.lastIndex = start;
  let depth = 1;
  for (let match = token.exec(source); match !== null; match = token.exec(source)) {
    if (match[0] === "[") depth += 1;
    else if (match[0] === "]") {
      depth -= 1;
      if (depth === 0) return source.slice(start, match.index);
    }
  }
  return undefined;
}

function pathValuesInAttribute(scanned: Scanned, body: string): string[] {
  const reasons: string[] = [];
  for (const match of body.matchAll(/\bpath\b/gu)) {
    const eq = consumeTrivia(body, match.index + 4);
    if (body[eq] !== "=") continue;
    const tail = body.slice(consumeTrivia(body, eq + 1));
    const end = tail.search(/[,)\]}]/u);
    reasons.push(...readReasons(scanned, end === -1 ? tail : tail.slice(0, end), true));
  }
  return reasons;
}

function pathAttributeReasons(scanned: Scanned, source: string): string[] {
  const reasons: string[] = [];
  for (const match of source.matchAll(/#/gu)) {
    const bracket = consumeTrivia(source, match.index + 1);
    if (source[bracket] !== "[") continue;
    const head = consumeTrivia(source, bracket + 1);
    const isPath = source.startsWith("path", head) && source[consumeTrivia(source, head + 4)] === "=";
    const isCfgAttr = source.startsWith("cfg_attr", head) && source[consumeTrivia(source, head + 8)] === "(";
    if (!isPath && !isCfgAttr) continue;
    const body = attributeBody(source, bracket + 1);
    if (body === undefined) {
      reasons.push(`${scanned.file} has an unclosed path attribute that this scan cannot read`);
      continue;
    }
    reasons.push(...pathValuesInAttribute(scanned, body));
  }
  return reasons;
}

function hasIncludeImport(source: string): boolean {
  const token = /\/\*[\s\S]*?\*\/|\/\/.*|;|\buse\b|\binclude\b/gu;
  let inUse = false;
  for (const match of source.matchAll(token)) {
    const text = match[0];
    if (text === ";") inUse = false;
    else if (text === "use") inUse = true;
    else if (text === "include" && inUse) return true;
  }
  return false;
}

function hiddenInputs(scanned: Scanned, source: string): string[] {
  const includeMention = /\b(include_(?:str|bytes)\b|include(?=\s*[!/]))/gu;
  const { file } = scanned;
  const reasons: string[] = [];
  for (const mention of source.matchAll(includeMention)) {
    const name = mention[1] as string;
    const arg = includeCallArgument(source, mention.index + name.length);
    if (arg !== undefined) reasons.push(...readReasons(scanned, arg, name === "include"));
    else reasons.push(`${file} names ${name} outside an include call this scan can read`);
  }
  reasons.push(...pathAttributeReasons(scanned, source));
  if (hasIncludeImport(source)) {
    reasons.push(`${file} imports include with a use declaration, which can rename it beyond this textual scan`);
  }
  return reasons;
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
    if (!owner?.local) continue;
    const source = await input.repo.readBlob(revision, file);
    if (source === undefined) throw new Error(`cannot read ${file} to scan its inputs`);
    for (const reason of hiddenInputs({ file, owner, crates }, source)) triggers.push({ file, reason });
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

function foreignManifestTriggers(
  candidateFiles: readonly string[],
  crates: readonly Crate[],
): ProviderForceFullTrigger[] {
  const known = new Set(crates.map((crate) => posix.join(crate.dir, "Cargo.toml")));
  return candidateFiles
    .filter((path) => posix.basename(path) === "Cargo.toml" && path !== "Cargo.toml" && !known.has(path))
    .map((file) => ({
      file,
      reason: `${file} is a Cargo manifest outside every workspace member, so its packages are not in the selected graph`,
    }));
}

function selectAffected(
  graph: CargoGraph,
  touches: ReturnType<typeof expandChangedPaths>,
): {
  claimed: string[];
  outsideMembers: ProviderForceFullTrigger[];
  selected: Map<string, Set<string>>;
} {
  const claimed: string[] = [];
  const outsideMembers: ProviderForceFullTrigger[] = [];
  const selected = new Map<string, Set<string>>();
  const { pkg } = lookups(graph);
  const label = (id: string) => targetId(pkg(id).name);
  for (const { path, tag } of touches) {
    const owner = ownerOf(path, graph.crates);
    if (!owner) continue;
    if (!owner.member) {
      outsideMembers.push({
        file: path,
        reason: `${path} belongs to crate ${owner.name}, which is not a workspace member`,
      });
      continue;
    }
    claimed.push(path);
    for (const [id, chain] of walkDependents(owner.id, graph.dependents, label)) {
      const reason = `${path} → ${chain} (${id === owner.id ? "crate" : "reverse-dependency"}${tagSuffix(tag)})`;
      selected.set(id, new Set([...(selected.get(id) ?? []), reason]));
    }
  }
  return { claimed, outsideMembers, selected };
}

function checkGateFlags(typecheck: AffectedProviderInput["repo"]["config"]["gates"]["typecheck"]): {
  flags: string[];
  problems: string[];
} {
  const commands = typecheckArgvs(typecheck);
  return commands.length === 1
    ? gateFlags(CHECK_GATE, commands[0])
    : {
        flags: [],
        problems: [
          `the configured full typecheck runs ${commands.length} commands, which a per-crate cargo check cannot reproduce`,
        ],
      };
}

async function evaluateRust(input: AffectedProviderInput): Promise<ProviderOutput> {
  const toolVersion = (await runCargo(["cargo", "--version"], input)).trim();
  const graph = parseCargoGraph(await runCargo(CARGO_METADATA.split(" "), input));
  const testGate = gateFlags(TEST_GATE, input.repo.config.gates.test);
  const checkGate = checkGateFlags(input.repo.config.gates.typecheck);
  const touches = expandChangedPaths(input.changed);
  for (const file of repositoryFiles(input.repo, touches)) {
    ownerOf(file, graph.crates)?.files.push(file);
  }
  const { claimed, outsideMembers, selected } = selectAffected(graph, touches);
  const targets = graph.crates.flatMap((crate): ProviderTarget[] => {
    const reasons = selected.get(crate.id);
    if (!reasons || !crate.member) return [];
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
            ...graph.crates
              .filter((crate) => crate.member && selected.has(crate.id))
              .flatMap((crate) => featureTriggers(crate.id, graph)),
            ...testGate.problems.map((reason) => ({ reason })),
          ]
        : []),
      ...outsideMembers,
      ...graph.triggers,
      ...foreignManifestTriggers(input.repo.candidateFiles, graph.crates),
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
