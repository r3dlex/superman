#!/usr/bin/env deno
import { createHash } from "node:crypto";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
// M1 bootstrap PR policy (G4 path policy and G8 traceability).
// G9 replay is evaluated separately by raw-gates.ts, never waived here.
// Runs on Node 26 type stripping, no dependencies. Ticket 06 (M7) replaces it
// with `superman gate ci`. Protected path: changes only in spec-kind PRs.
import { execFileSync } from "./exec.ts";

const PROTECTED = [
  ".archgate/**",
  "docs/adr/**",
  ".claude/settings.json",
  "superman.lock.json",
  "superman.*.json",
  ".github/workflows/**",
  ".github/hooks/**",
  "CODEOWNERS",
  "LICENSE",
  ".superman/**",
  ".superman/vault/vault.json",
  ".superman/vault/raw/**",
  ".superman/release/**",
  "biome.json",
  "biome.jsonc",
  "lefthook*",
  ".lefthook*",
  ".config/lefthook*",
  ".config/lefthook/**",
  ".npmrc",
  "**/.pnpmfile.*",
  "pnpm-workspace.yaml",
  "pnpm-lock.yaml",
  "**/.gitignore",
  ".mcp.json",
  ".codex/config.toml",
  "opencode.json",
  "opencode.jsonc",
  "**/tsconfig*.json",
  "**/vitest.config.*",
  "**/stryker.config.*",
  "**/knip.json",
  "**/.jscpd.json",
  // The Deno configuration and resolution inputs are effective inputs: they
  // carry the import map, the lock, the type inputs and the task argv the
  // Deno runtime graph resolves, so they change only in a spec-kind PR.
  "**/deno.json",
  "**/deno.jsonc",
  "**/deno.lock",
  "**/import_map.json",
  ".claude-plugin/**",
  ".codex-plugin/**",
  ".agents/plugins/**",
];
const PROTECTED_LOWER = PROTECTED.map((pattern) => pattern.toLowerCase());
// Spec-kind (Gate 1) PRs: specs, decisions, rules, glossary, config, CI and the
// rest of the protected list, plus the npm setup files. Never source code.
// WORKFLOW.md is the root's operational map: which command answers which
// question, and what each result proves. It is a Gate 1 document, reviewed
// with the other root documents. AGENTS.md and docs/agents/ hold the agent
// skills' repository configuration, which setup-matt-pocock-skills writes.
const SPEC_EXTRA = [
  "GLOSSARY.md",
  "CONTEXT.md",
  "README.md",
  "WORKFLOW.md",
  "AGENTS.md",
  "docs/agents/**",
  "package.json",
  "pnpm-lock.yaml",
  ".gitignore",
];
const CHORE_SKILLS = [
  "superman.lock.json",
  "skills/**",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
  ".claude-plugin/marketplace.json",
  ".agents/plugins/marketplace.json",
  "wiki/log.md",
];
const RATCHET = "superman.ratchet.json";
// Content only, never a carve-out for vault policy or raw source imports.
const KNOWLEDGE = ["wiki/**.md", ".superman/vault/candidates/**.md"];
// The Kinds a ticket declares; a brought ticket declares only the first two.
const BROUGHT_KINDS = ["behavior", "refactor"];
const TICKET_KINDS = [...BROUGHT_KINDS, "knowledge"];
// A regular, non-executable file's mode in a Git tree.
const REGULAR_FILE = "100644";
const candidate = Deno.env.get("HEAD_SHA") || "HEAD";

type Finding = { file?: string; message: string };
/** One `git ls-tree` entry, `<mode> <type> <object>\t<path>`. */
type TreeEntry = { path: string; mode: string };

function git(args: string[]): string {
  return execFileSync("git", args, {
    encoding: "utf8",
    shell: false,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 64 * 1024 * 1024,
  });
}

function gitOk(args: string[]): boolean {
  try {
    execFileSync("git", args, { stdio: "ignore", shell: false });
    return true;
  } catch {
    return false;
  }
}

function globToRegExp(glob: string): RegExp {
  let out = "";
  // The scan names the index it resumes at, and the loop's own header applies
  // it: the index advances by at least one character per step. A scan that
  // consumed a two-character marker therefore never reads that marker twice, a
  // scan whose index ran backwards leaves the pattern instead of reading it
  // again, and a scan whose body does nothing still advances.
  let resume = 0;
  for (let i = 0; i < glob.length; i = Math.max(i + 1, resume)) {
    const c = glob[i];
    resume = i + 1;
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        out += "(?:[\\s\\S]*/)?";
        resume = i + 3;
      } else {
        out += "[\\s\\S]*";
        resume = i + 2;
      }
    } else if (c === "*") {
      out += "[^/]*";
    } else {
      out += c.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

function matchesAny(file: string, globs: string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(file));
}

function readAt(rev: string, file: string): string | null {
  try {
    return git(["show", `${rev}:${file}`]);
  } catch {
    return null;
  }
}

// JSONC policy is parsed without treating comment markers inside strings as comments.
function readJSONC(text: string): Record<string, unknown> {
  let cleaned = "";
  let quoted = false;
  // The scan names the index it resumes at, and the loop's own header applies
  // it: the index advances by at least one character per step. A scan that
  // consumed an escaped character or a comment marker therefore never reads it
  // twice, a scan whose index ran backwards leaves the text instead of reading
  // it again, and a scan whose body does nothing still advances.
  let resume = 0;
  for (let i = 0; i < text.length; i = Math.max(i + 1, resume)) {
    const c = text[i];
    resume = i + 1;
    if (quoted) {
      cleaned += c;
      if (c === "\\") {
        cleaned += text[i + 1] ?? "";
        resume = i + 2;
      } else if (c === '"') {
        quoted = false;
      }
    } else if (c === '"') {
      quoted = true;
      cleaned += c;
    } else if (text.startsWith("//", i)) {
      // A line comment runs to the end of its line, or to the end of the text.
      const newline = text.indexOf("\n", i);
      cleaned += "\n";
      resume = newline < 0 ? text.length : newline + 1;
    } else if (text.startsWith("/*", i)) {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new Error("Unterminated policy comment");
      cleaned += " ";
      resume = end + 2;
    } else {
      if (c === "}" || c === "]") cleaned = cleaned.replace(/,\s*$/u, "");
      cleaned += c;
    }
  }
  const value: unknown = JSON.parse(cleaned);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected a policy object");
  return value as Record<string, unknown>;
}

// JavaScript configs and unknown-extension files executed by pinned Vitest share
// this check. Static includes stay supported; unmodeled loaders fail closed.
function executablePolicyRefs(text: string): string[] {
  if (
    [...text.matchAll(/"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|[/`]/gu)].some(
      ([token]) => token === "/" || token === "`",
    )
  )
    throw new Error("Executable policy comments, slash expressions and templates require reviewed lexical modeling");
  const refs: string[] = [];
  for (const match of text.matchAll(
    /(?:^|[;\r\n\u2028\u2029}])\s*(?:import\s+(?:[^;]*?\sfrom\s*)?|export\s+[^;]*?\sfrom\s*)["']([^"']+)["']|\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/gu,
  ))
    refs.push(match[1] ?? match[2]);
  if (/\b(?:import|require)\s*\(\s*[^\s"']|\b(?:readFile(?:Sync)?|readdir(?:Sync)?|globSync)\s*\(/u.test(text))
    throw new Error("Dynamic policy input loading is not modeled by the bootstrap");
  const stripped = text
    .replace(/"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'/gu, '""')
    .replace(/\bmodule\s*\.\s*exports\b/gu, "");
  if (
    /\\|\b(?:process|globalThis|global|module|eval|Function|Reflect|Object|fetch|constructor|getBuiltinModule)\b|\brequire\b(?!\s*\(\s*""\s*\))|(?:[\w$)\]}]|[{,])\s*\[/u.test(
      stripped,
    )
  )
    throw new Error(
      "Module-loader capabilities, computed access and escaped identifiers require reviewed input modeling",
    );
  return refs;
}

function effectivePolicy(base: string): { paths: Set<string>; findings: Finding[]; globs: string[] } {
  const paths = new Set<string>();
  const findings: Finding[] = [];
  const globs = [...PROTECTED];
  const configName =
    /(^|\/)(?:tsconfig[^/]*\.json|biome\.jsonc?|vitest\.config\.[^/]+|stryker\.config\.[^/]+|knip\.jsonc?|\.jscpd\.json|\.pnpmfile\.[cm]?js|\.?lefthook[^/]*\.(?:ya?ml|toml|json))$/u;
  for (const revision of [base, candidate]) {
    const tree = new Map(
      git(["ls-tree", "-r", "-z", revision])
        .split("\0")
        .filter(Boolean)
        .map((entry) => {
          const tab = entry.indexOf("\t");
          return [entry.slice(tab + 1), entry.slice(0, tab)] as const;
        }),
    );
    const visited = new Set<string>();
    const visit = (file: string, fromExecutable = false): void => {
      if (visited.has(file)) return;
      visited.add(file);
      paths.add(file);
      if (matchesAny(file, KNOWLEDGE)) {
        findings.push({ file, message: "G4: Governing policy cannot live under writable knowledge roots" });
      }
      if (!/^100(?:644|755) /u.test(tree.get(file) ?? "")) {
        findings.push({
          file,
          message: "G4: Effective policy inputs must exist as regular files, not aliases or symlinks",
        });
        return;
      }
      const text = readAt(revision, file) ?? "";
      const refs: string[] = [];
      try {
        if (/\.jsonc?$/u.test(file)) {
          const data = readJSONC(text);
          if (data.extends !== undefined) {
            const values = Array.isArray(data.extends) ? data.extends : [data.extends];
            if (!values.every((ref) => typeof ref === "string")) throw new Error("Invalid policy extends");
            refs.push(...(values as string[]));
          }
          if (Array.isArray(data.references))
            for (const ref of data.references) {
              if (!ref || typeof ref.path !== "string") throw new Error("Invalid compiler reference");
              refs.push(ref.path.startsWith(".") ? ref.path : `./${ref.path}`);
            }
        } else if (/\.[cm]?[jt]sx?$/u.test(file) || fromExecutable) {
          // Static includes stay in the closure. Unknown-extension files reached
          // from executable policy (vitest.config.cjs → *.data) use the same checks.
          refs.push(...executablePolicyRefs(text));
        } else {
          // No hook configuration is installed at bootstrap. Refuse unknown include
          // syntax rather than claiming a complete TOML/YAML/remote resolver.
          if (/\b(?:extends|include|configs?|remotes?)\s*[:=]/u.test(text))
            throw new Error("Hook include/remote closure requires reviewed activation");
          for (const match of text.matchAll(
            /(?:^|[;\r\n\u2028\u2029}])\s*(?:import\s+(?:[^;]*?\sfrom\s*)?|export\s+[^;]*?\sfrom\s*)["']([^"']+)["']|\b(?:require|import)\s*\(\s*["']([^"']+)["']\s*\)/gu,
          ))
            refs.push(match[1] ?? match[2]);
        }
        for (const ref of refs) {
          if (ref.includes("\\")) throw new Error("Escaped policy identities require reviewed input modeling");
          if (/^(?:node:)?fs(?:\/promises)?$/u.test(ref)) {
            throw new Error("Filesystem policy loading requires reviewed input modeling, including aliased reads");
          }
          if (/^(?:node:)?module$/u.test(ref))
            throw new Error("Module-loader policy inputs require reviewed modeling, including aliased loaders");
          if (posix.isAbsolute(ref) || (ref.includes(":") && !ref.startsWith("node:")))
            throw new Error("Absolute/URL policy inputs require reviewed input modeling");
          const packageName = JSON.parse(readAt(revision, "package.json") ?? "{}").name;
          if (
            ref.startsWith("#") ||
            (typeof packageName === "string" && (ref === packageName || ref.startsWith(`${packageName}/`)))
          ) {
            throw new Error("Local package policy aliases require reviewed input modeling");
          }
          // A lock can freeze a local package's destination without freezing its bytes.
          if (!ref.startsWith(".")) {
            // Only the reviewed external Vitest helpers have a resolution profile:
            // vitest/config, and vitest/node for the Stryker-only config's test
            // sequencer (decision 58), each in the two reviewed Vitest configs.
            // Pin/lock/workspace changes must establish a new profile at Gate 1. Each
            // reviewed lock stays listed, so the base of a lock change still resolves.
            if (
              (ref === "vitest/config" || ref === "vitest/node") &&
              (file === "vitest.config.ts" || file === "vitest.config.stryker.ts") &&
              /^100(?:644|755) /u.test(tree.get("package.json") ?? "") &&
              JSON.parse(readAt(revision, "package.json") ?? "{}").devDependencies?.vitest === "5.1.2" &&
              JSON.parse(readAt(revision, ".superman/ci/bootstrap.json") ?? "{}").tools?.vitest === "5.1.2" &&
              !tree.has("pnpm-workspace.yaml") &&
              [
                "cdeabea99c80d8d4bbb3bf09d7f9677defbcd94ec22a0064d9c0b1159091772b",
                "d5c245a6ce12ceebcf175d9eb4f1569486e36e590db1e17dece40590ec2755ed",
                "818367ab5c0417db5ebb7f12bed66cdbb4df03003eb14e0e917218cb0f0ca592",
                "4dc42b7441290980eb05098e09070983cf44845aa9b3994ac7eab679ec6837a2",
                "13671e28ee7279540e19dfeea8db2eeafa48f50cf0074e46585d0e1153f4ce95",
                "74ea817164381280ef0680cc1923b8ffa3cbba60efc3419d59d8fff00384d040",
              ].includes(
                createHash("sha256")
                  .update(readAt(revision, "pnpm-lock.yaml") ?? "")
                  .digest("hex"),
              )
            )
              continue;
            throw new Error("Package policy resolution requires reviewed input modeling");
          }
          const relative = posix.normalize(posix.join(posix.dirname(file), ref));
          if (relative.startsWith("../") || posix.isAbsolute(relative))
            throw new Error("Policy input escapes the repository");
          const resolved = [
            relative,
            `${relative}.json`,
            `${relative}.ts`,
            `${relative}.js`,
            `${relative}/tsconfig.json`,
            `${relative}/index.ts`,
          ].find((path) => tree.has(path));
          if (!resolved) throw new Error(`Unresolved local policy input ${ref}`);
          visit(resolved, /\.[cm]?[jt]sx?$/u.test(file) || (fromExecutable && !/\.jsonc?$/u.test(file)));
        }
      } catch (error) {
        findings.push({
          file,
          message: `G4: Cannot establish effective policy: ${error instanceof Error ? error.message : "invalid config"}`,
        });
      }
    };
    for (const file of tree.keys()) if (configName.test(file)) visit(file);
    const inventory = readAt(revision, ".superman/ci/bootstrap.json");
    if (inventory !== null) {
      try {
        const declared = JSON.parse(inventory).policyInputs;
        if (
          !Array.isArray(declared) ||
          !declared.every(
            (file) => typeof file === "string" && !file.startsWith("/") && !file.split("/").includes(".."),
          )
        )
          throw new Error("Invalid policy input inventory");
        for (const file of declared) visit(file);
      } catch {
        findings.push({
          file: ".superman/ci/bootstrap.json",
          message: "G4: Cannot establish reviewed policy input inventory",
        });
      }
    }
    const configured = readAt(revision, "superman.config.json");
    if (configured !== null) {
      try {
        const data = JSON.parse(configured);
        const extra = data.paths?.protected ?? [];
        if (!Array.isArray(extra) || !extra.every((item) => typeof item === "string"))
          throw new Error("Invalid paths.protected");
        globs.push(...extra);
      } catch {
        findings.push({ file: "superman.config.json", message: "G4: Cannot establish configured protected paths" });
      }
    }
  }
  return { paths, findings, globs };
}

function checkRatchet(base: string): Finding[] {
  const before = readAt(base, RATCHET);
  const after = readAt(candidate, RATCHET);
  if (before === null || after === null) {
    return [{ file: RATCHET, message: "Creating or deleting the ratchet file needs a spec-kind PR" }];
  }
  const findings: Finding[] = [];
  let a: Record<string, unknown>;
  let b: Record<string, unknown>;
  try {
    b = JSON.parse(before) as Record<string, unknown>;
    a = JSON.parse(after) as Record<string, unknown>;
  } catch {
    return [{ file: RATCHET, message: "Ratchet file is not valid JSON" }];
  }
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const was = b[key];
    const now = a[key];
    if (was === now) continue;
    if (typeof was !== "number" || typeof now !== "number") {
      findings.push({
        file: RATCHET,
        message: `Ratchet key "${key}" added, removed or not numeric: needs a spec-kind PR`,
      });
    } else if (key.startsWith("mutationScore") && now < was) {
      findings.push({ file: RATCHET, message: `${key} lowered ${was} -> ${now}; ticket PRs may only raise it` });
    } else if (key.startsWith("jscpd") && now > was) {
      findings.push({ file: RATCHET, message: `${key} raised ${was} -> ${now}; ticket PRs may only lower it` });
    } else if (!key.startsWith("mutationScore") && !key.startsWith("jscpd")) {
      findings.push({ file: RATCHET, message: `Unknown ratchet key "${key}" changed: needs a spec-kind PR` });
    }
  }
  return findings;
}

function onlyStatusLineChanged(base: string, file: string): boolean {
  const diff = git(["diff", "-U0", "--no-renames", `${base}...${candidate}`, "--", file]);
  const changed = diff
    .split("\n")
    .filter((l) => (l.startsWith("+") || l.startsWith("-")) && !l.startsWith("+++") && !l.startsWith("---"));
  return changed.length > 0 && changed.every((l) => /^[+-](\*\*)?Status:(\*\*)?\s/.test(l));
}

function checkHookToolPolicy(base: string): Finding[] {
  for (const rev of [base, candidate]) {
    const mode = git(["ls-tree", rev, "--", "package.json"]);
    if (mode && !/^100(?:644|755) /u.test(mode)) {
      return [{ file: "package.json", message: "G4: Package policy must be a regular file, never a symlink" }];
    }
  }
  const fields = [
    ["devDependencies", "lefthook"],
    ["dependencies", "lefthook"],
    ["optionalDependencies", "lefthook"],
    ["packageManager"],
    ["pnpm"],
    ...["preinstall", "install", "postinstall", "preprepare", "prepare", "postprepare", "prepublish"].map((name) => [
      "scripts",
      name,
    ]),
  ];
  const gateFields = [
    ["engines", "node"],
    ["scripts", "coverage"],
    ["knip"],
    ["overrides"],
    ["resolutions"],
    ...["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"].flatMap((section) =>
      [
        "archgate",
        "tsrs",
        "typescript",
        "@biomejs/biome",
        "vitest",
        "@vitest/coverage-v8",
        "c8",
        "knip",
        "jscpd",
        "@stryker-mutator/core",
        "@stryker-mutator/vitest-runner",
        "@types/node",
      ].map((name) => [section, name]),
    ),
  ];
  try {
    const before: unknown = JSON.parse(readAt(base, "package.json") ?? "{}");
    const after: unknown = JSON.parse(readAt(candidate, "package.json") ?? "{}");
    const field = (value: unknown, path: string[]): unknown =>
      path.reduce<unknown>(
        (item, key) => (item !== null && typeof item === "object" ? (item as Record<string, unknown>)[key] : undefined),
        value,
      );
    return [...fields, ...gateFields]
      .filter((path) => !isDeepStrictEqual(field(before, path), field(after, path)))
      .map((path) => ({
        file: "package.json",
        message: fields.includes(path)
          ? `G4: Lefthook pin or lifecycle policy /${path.join("/")} needs a spec-kind PR`
          : `G4: Protected package field /${path.join("/")} needs a spec-kind PR`,
      }));
  } catch {
    return [
      { file: "package.json", message: "G4: Cannot verify Lefthook pin or lifecycle policy in invalid package JSON" },
    ];
  }
}

function checkConfiguredFields(base: string): Finding[] {
  const findings: Finding[] = [];
  for (const revision of [base, candidate]) {
    const text = readAt(revision, "superman.config.json");
    if (text === null) continue;
    try {
      const entries = JSON.parse(text).paths?.protectedFields ?? [];
      if (!Array.isArray(entries)) throw new Error("Expected protectedFields array");
      for (const entry of entries) {
        if (
          !entry ||
          typeof entry.file !== "string" ||
          !Array.isArray(entry.pointers) ||
          entry.file.startsWith("/") ||
          entry.file.split("/").includes("..")
        )
          throw new Error("Invalid protected field declaration");
        for (const rev of [base, candidate]) {
          const mode = git(["ls-tree", rev, "--", entry.file]);
          if (mode && !/^100(?:644|755) /u.test(mode)) {
            findings.push({
              file: entry.file,
              message: "G4: Protected-field files must be regular files, never symlinks",
            });
          }
        }
        const before = readAt(base, entry.file);
        const after = readAt(candidate, entry.file);
        const a: unknown = before === null ? undefined : JSON.parse(before);
        const b: unknown = after === null ? undefined : JSON.parse(after);
        for (const pointer of entry.pointers) {
          if (typeof pointer !== "string" || (pointer !== "" && !pointer.startsWith("/")) || /~(?![01])/u.test(pointer))
            throw new Error("Invalid JSON pointer");
          const keys =
            pointer === ""
              ? []
              : pointer
                  .slice(1)
                  .split("/")
                  .map((key: string) => key.replace(/~1/gu, "/").replace(/~0/gu, "~"));
          const select = (value: unknown) =>
            keys.reduce(
              (item: unknown, key: string): unknown =>
                item !== null && typeof item === "object" && Object.hasOwn(item, key)
                  ? (item as Record<string, unknown>)[key]
                  : undefined,
              value,
            );
          if (!isDeepStrictEqual(select(a), select(b)))
            findings.push({
              file: entry.file,
              message: `G4: Protected field ${pointer} added, removed or changed; needs a spec-kind PR`,
            });
        }
      }
    } catch {
      findings.push({
        file: "superman.config.json",
        message: "G4: Cannot verify protected fields; invalid declaration or referenced JSON",
      });
    }
  }
  return findings;
}

function main(): number {
  const headRef = Deno.env.get("HEAD_REF") ?? "";
  const baseRef = Deno.env.get("BASE_REF") || "main";
  const base = Deno.env.get("BASE_SHA") || `origin/${baseRef}`;
  for (const sha of [Deno.env.get("HEAD_SHA"), Deno.env.get("BASE_SHA")]) {
    if (sha && !/^[a-f0-9]{40}$/u.test(sha)) throw new Error("Event revisions must be full commit SHAs");
  }
  const files = git(["diff", "--name-only", "-z", "--no-renames", `${base}...${candidate}`])
    .split("\0")
    .filter((f) => f !== "");
  const findings: Finding[] = [];
  const notes: string[] = [];
  const policy = effectivePolicy(base);
  findings.push(...policy.findings);
  // Inspect the committed tree, not the checkout's possibly followed symlinks.
  const identities = new Map<string, string>();
  for (const entry of git(["ls-tree", "-r", "-z", candidate]).split("\0")) {
    if (!entry) continue;
    const tab = entry.indexOf("\t");
    const file = entry.slice(tab + 1);
    const identity = file.normalize("NFC").toLowerCase();
    if (identities.has(identity))
      findings.push({ file, message: `G4: Case/Unicode path collision with ${identities.get(identity)}` });
    identities.set(identity, file);
    if (matchesAny(identity, PROTECTED_LOWER) && !matchesAny(file, PROTECTED)) {
      findings.push({ file, message: "G4: Case/Unicode alias of a protected policy path" });
    }
    if (/^(?:wiki(?:\/|$)|\.superman\/vault\/candidates(?:\/|$))/u.test(identity) && !/^100(644|755) /u.test(entry)) {
      findings.push({ file, message: "G4: Knowledge paths must be regular files, never symlinks or submodules" });
    }
  }

  const spec = /^spec\/([a-z0-9][a-z0-9-]*)$/.exec(headRef);
  const ticket = /^ticket\/([a-z0-9][a-z0-9-]*)-(\d{2,})$/.exec(headRef);
  const chore = /^chore\/skills-[a-z0-9-]+$/.test(headRef);
  const wikiChore = /^chore\/wiki-[a-z0-9-]+$/.test(headRef);

  if (!spec) findings.push(...checkConfiguredFields(base));

  if (spec) {
    // A lane is judged as its landing spec (GC04): it carries that spec's
    // .scratch/<slug>/ evidence under its own name and gains no other path.
    // The lane form is spec/<slug>-<lane>: the landing slug is the longest
    // hyphen-boundary prefix of the name whose .scratch/<prefix>/spec.md the
    // base carries, by exact directory, and the whole name when none does (a
    // new spec). So a name that extends an existing slug is a lane of it,
    // even when it means a new spec. The legacy spec/<slug>--<lane> form
    // stays: everything before the first "--" is the slug.
    const name = spec[1];
    const prefixes = name.includes("--")
      ? [name.split("--")[0]]
      : [...name.matchAll(/-/gu)].map((hyphen) => name.slice(0, hyphen.index)).concat(name);
    const slug =
      prefixes.length === 1
        ? prefixes[0]
        : ([...prefixes].reverse().find((prefix) => gitOk(["cat-file", "-e", `${base}:.scratch/${prefix}/spec.md`])) ??
          name);
    const allowed = [`.scratch/${slug}/**`, ...policy.globs, ...policy.paths, ...SPEC_EXTRA, ...KNOWLEDGE];
    for (const f of files) {
      if (f === "src" || f.startsWith("src/") || !matchesAny(f, allowed))
        findings.push({ file: f, message: "spec-kind PRs may not change this path (no source code at Gate 1)" });
    }
    notes.push(`kind: spec (${spec[1]})`, "G8 traceability: n/a (spec-kind)", "G9 test-first: n/a (spec-kind)");
  } else if (ticket) {
    const [, slug, nn] = ticket;
    const ticketDir = `.scratch/${slug}/issues/`;
    // The ticket files of a revision. G9 in raw-gates.ts counts the same
    // files: Markdown files directly under the issues directory, each named by
    // its leading number, listed NUL-separated so no name is quoted.
    const ticketFiles = (revision: string): TreeEntry[] =>
      git(["ls-tree", "-r", "-z", revision, "--", ticketDir])
        .split("\0")
        .map((entry) => ({ path: entry.slice(entry.indexOf("\t") + 1), mode: entry.slice(0, entry.indexOf(" ")) }))
        .filter(({ path }) => /^\d+-[^/]*\.md$/u.test(path.slice(ticketDir.length)));
    // The files of the ticket this branch names: its number, spelled as the
    // branch spells it.
    const branchTicket = (listed: TreeEntry[]) => listed.filter(({ path }) => path.startsWith(`${ticketDir}${nn}-`));
    const baseFiles = ticketFiles(base);
    const approved = branchTicket(baseFiles).map(({ path }) => path);
    // The base holds a number in any spelling: 01 and 001 name one ticket.
    const sameNumberFiles = baseFiles
      .map(({ path }) => path)
      .filter((path) => Number.parseInt(path.slice(ticketDir.length), 10) === Number(nn));
    // A brought ticket: when the base holds no ticket of its number, a bugfix
    // or a small change request adds that one ticket file, absent where the PR
    // branched from the base, and G8 reads it from the head. An approved ticket
    // the base has since renumbered is one the PR edits, not adds.
    const onHead = sameNumberFiles.length === 0 ? branchTicket(ticketFiles(candidate)) : [];
    const atMergeBase = ticketFiles(git(["merge-base", base, candidate]).trim()).map(({ path }) => path);
    const added = onHead.filter(({ path }) => !atMergeBase.includes(path));
    const brought = onHead.length === 1 && added.length === 1 ? onHead[0] : undefined;
    // G8: the spec exists on the base branch, and the ticket on the base branch or in this PR.
    if (!gitOk(["cat-file", "-e", `${base}:.scratch/${slug}/spec.md`])) {
      findings.push({ message: `G8: .scratch/${slug}/spec.md does not exist on ${base}` });
    }
    if (approved.length !== 1 && !brought) {
      let message = `G8: expected exactly one ${ticketDir}${nn}-*.md on ${base}, found ${approved.length}`;
      if (approved.length === 0 && sameNumberFiles.length > 0)
        message = `G8: ${base} holds ticket ${Number(nn)} as ${sameNumberFiles.join(", ")}, so this PR cannot bring it`;
      else if (added.length > 0)
        message = `G8: a ticket PR brings exactly one ${ticketDir}${nn}-*.md that it adds and ${base} lacks; the head has ${onHead.length}`;
      findings.push({ message });
    }
    const ticketFile = approved[0];
    // The value of each "Kind:" line, read whole: a value with more text after
    // it is no Kind, and G8 refuses it. G9 in raw-gates.ts reads the same
    // lines and requires exactly one in every ticket. G8 requires that only of
    // a brought ticket: of an approved-base ticket it takes the first Kind line
    // and reads one with none as behavior, so G9 still refuses an approved-base
    // ticket with no Kind line or several.
    const kindValues = (text: string | null) =>
      [...(text ?? "").matchAll(/^(?:\*\*)?Kind:(?:\*\*)?[ \t]*(.*?)[ \t]*$/gmu)].map((match) => match[1]);
    let kinds: string[] = [];
    // The note names the Kind that was read: a brought ticket refused for its
    // mode is never read, and a ticket with no Kind line is behavior.
    let kindNote = "behavior (default)";
    if (brought) {
      // A brought ticket is a regular, non-executable file: a symlink's target
      // text could carry a Kind line. Only an approved-base ticket may declare
      // knowledge, so a brought ticket names behavior or refactor, exactly once.
      if (brought.mode !== REGULAR_FILE) {
        findings.push({
          file: brought.path,
          message: `G8: a brought ticket is a regular, non-executable file (mode ${REGULAR_FILE}), never a symlink or submodule`,
        });
        kindNote = "unread, brought by this PR";
      } else {
        kinds = kindValues(readAt(candidate, brought.path));
        const found = kinds.join(", ") || "none";
        if (kinds.length !== 1 || !BROUGHT_KINDS.includes(kinds[0]))
          findings.push({
            file: brought.path,
            message: `G8: a brought ticket declares exactly one Kind, behavior or refactor, found ${found}`,
          });
        kindNote = `${found}, brought by this PR`;
      }
    } else if (ticketFile) {
      // An approved-base ticket's first Kind line counts; with none, it is a
      // behavior ticket.
      kinds = kindValues(readAt(base, ticketFile)).slice(0, 1);
      if (kinds.length && !TICKET_KINDS.includes(kinds[0])) {
        findings.push({
          file: ticketFile,
          message: `Kind must be behavior, refactor or knowledge, found "${kinds[0]}"`,
        });
      }
      if (kinds.length) kindNote = kinds[0];
    }
    const knowledgeTicket = !brought && kinds[0] === "knowledge";
    // G4: no protected paths; ratchet may only tighten; only the own ticket's
    // Status line, or the brought ticket file.
    for (const f of files) {
      if (knowledgeTicket && !matchesAny(f, KNOWLEDGE) && !(f === ticketFile && onlyStatusLineChanged(base, f))) {
        findings.push({
          file: f,
          message: "G4: knowledge tickets may only change wiki/candidate content and their own Status line",
        });
      } else if (f === RATCHET) {
        findings.push(...checkRatchet(base));
      } else if (f === "package.json" && !policy.paths.has(f)) {
        findings.push(...checkHookToolPolicy(base));
      } else if (policy.paths.has(f) || (matchesAny(f, policy.globs) && !matchesAny(f, KNOWLEDGE))) {
        findings.push({
          file: f,
          message: "G4: ticket PRs may not touch protected paths (use a spec-kind follow-up PR)",
        });
      } else if (f.startsWith(".scratch/") && f !== brought?.path) {
        if (f !== ticketFile || !onlyStatusLineChanged(base, f)) {
          findings.push({ file: f, message: "G4: ticket PRs may only edit the Status line of their own ticket" });
        }
      }
    }
    notes.push(
      `kind: ticket (${slug} #${nn}, Kind: ${kindNote})`,
      knowledgeTicket
        ? "G9 test-first: n/a (knowledge-only ticket)"
        : "G9 test-first: delegated to raw-gates.ts (not evaluated by pr-policy)",
    );
  } else if (chore) {
    for (const f of files) {
      if (!matchesAny(f, CHORE_SKILLS))
        findings.push({
          file: f,
          message: "chore/skills-* PRs may only change canonical skills, thin manifests/catalogs, lock and wiki/log.md",
        });
    }
    notes.push("kind: chore/skills", "G8 traceability: n/a (chore)", "G9 test-first: n/a (chore)");
  } else if (wikiChore) {
    for (const f of files) {
      if (!matchesAny(f, KNOWLEDGE))
        findings.push({ file: f, message: "G4: chore/wiki-* PRs may only change wiki and candidate content" });
    }
    notes.push("kind: chore/wiki", "G8 traceability: n/a (chore)", "G9 test-first: n/a (knowledge-only chore)");
  } else if (headRef === "main") {
    // The nightly runs on main, after the merge. There is no pull request and
    // no pull-request kind: the path policy is decided by the merge that
    // produced main, not by this run.
    notes.push("kind: main (nightly)", "G4 protected paths: n/a (post-merge run on main)");
  } else {
    findings.push({
      message: `Unknown PR kind for branch "${headRef}"; use spec/<slug>, ticket/<slug>-<nn>, chore/skills-<name> or chore/wiki-<name>`,
    });
  }

  for (const n of notes) console.log(n);
  console.log(`changed files: ${files.length}`);
  for (const f of findings) {
    const where = f.file ? ` file=${f.file}` : "";
    console.log(`::error${where}::${f.message}`);
  }
  console.log(findings.length === 0 ? "pr-policy: pass" : `pr-policy: fail (${findings.length})`);
  return findings.length === 0 ? 0 : 1;
}

process.exitCode = main();
