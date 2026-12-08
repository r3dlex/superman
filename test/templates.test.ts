import { expect, test } from "vitest";
import { canonicalJson } from "../src/canonicalJson.ts";
import { matchesAny } from "../src/glob.ts";
import { readSchema, validateSchema } from "../src/schema.ts";
import { mergeAgents } from "../src/templates/agents.ts";
import { type ConfigOptions, configTemplate, isSafeRepoPath, normalizeAdrsDir } from "../src/templates/config.ts";
import { gen001AdrTemplate, gen001RulesTemplate } from "../src/templates/gen001.ts";
import { parseAppId } from "../src/templates/identity.ts";
import { lefthookEffective, lefthookTemplate, lefthookVersion } from "../src/templates/lefthook.ts";
import { lockTemplate } from "../src/templates/lock.ts";
import { denoConfigTemplate, runtimeTemplate } from "../src/templates/runtime.ts";

function options(repoKind?: ConfigOptions["repoKind"]): ConfigOptions {
  return {
    appId: 123456,
    appSlug: "acme-agent",
    approver: "octo-approver",
    repo: "acme/widgets",
    requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    ...(repoKind === undefined ? {} : { repoKind }),
  };
}

test("canonicalJson sorts keys and handles arrays, null and undefined", () => {
  expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  expect(canonicalJson({ b: undefined, a: 1 })).toBe('{"a":1}');
  expect(canonicalJson([1, undefined, "a"])).toBe('[1,null,"a"]');
  expect(canonicalJson(null)).toBe("null");
});

test("the ts config enables knip, jscpd and a strict archgate", () => {
  const gates = JSON.parse(configTemplate(options())) as { gates: Record<string, unknown> };
  expect((gates.gates.knip as { enabled: boolean }).enabled).toBe(true);
  expect((gates.gates.jscpd as { enabled: boolean }).enabled).toBe(true);
  expect((gates.gates.archgate as { strict: boolean }).strict).toBe(true);
});

test("the polyglot config disables knip, omits optional staged/related gates and validates once filled", () => {
  const config = JSON.parse(configTemplate(options("polyglot"))) as { gates: Record<string, unknown> };
  expect((config.gates.knip as { enabled: boolean }).enabled).toBe(false);
  expect((config.gates.jscpd as { enabled: boolean }).enabled).toBe(true);
  expect((config.gates.archgate as { strict: boolean }).strict).toBe(true);
  expect(config.gates).not.toHaveProperty("lintStaged");
  expect(config.gates).not.toHaveProperty("testRelated");
  config.gates.typecheck = ["mix", "compile", "--warnings-as-errors"];
  config.gates.lint = ["mix", "format", "--check-formatted"];
  config.gates.test = ["mix", "test"];
  expect(validateSchema(config, readSchema("config"))).toEqual([]);
});

test("the generated protected list covers every Lefthook config shape", () => {
  const config = JSON.parse(configTemplate(options())) as { paths: { protected: string[] } };
  const protectedPaths = config.paths.protected;
  expect(matchesAny(protectedPaths, "lefthook.yml")).toBe(true);
  expect(matchesAny(protectedPaths, ".lefthook-local.yml")).toBe(true);
  expect(matchesAny(protectedPaths, ".config/lefthook.yml")).toBe(true);
  expect(matchesAny(protectedPaths, ".config/lefthook/main.yml")).toBe(true);
});

test("the generated protected list and fields cover the full §5.3 inventory", () => {
  const config = JSON.parse(configTemplate(options())) as {
    paths: { protected: string[]; protectedFields: { file: string; pointers: string[] }[] };
  };
  const protectedPaths = config.paths.protected;
  for (const sample of [
    "docs/adr/0001-demo.md",
    ".claude/settings.json",
    "superman.lock.json",
    "biome.jsonc",
    "packages/a/knip.json",
    "packages/a/.jscpd.json",
    "deno.json",
    "packages/a/deno.jsonc",
    "deno.lock",
    "import_map.json",
    "sub/import_map.dev.json",
    ".deno-version",
    ".pnpmfile.cjs",
    "pnpm-workspace.yaml",
    ".gitignore",
    ".mcp.json",
    ".codex/config.toml",
    "opencode.json",
    "opencode.jsonc",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    ".agents/plugins/marketplace.json",
  ]) {
    expect(matchesAny(protectedPaths, sample), sample).toBe(true);
  }
  const pkg = config.paths.protectedFields.find((entry) => entry.file === "package.json");
  expect(pkg).toBeDefined();
  for (const pointer of [
    "/packageManager",
    "/engines/node",
    "/engines/deno",
    "/bin",
    "/main",
    "/exports",
    "/imports",
    "/files",
    "/pnpm",
    "/overrides",
    "/resolutions",
    "/knip",
    "/scripts/coverage",
    "/scripts/preinstall",
    "/scripts/install",
    "/scripts/postinstall",
    "/scripts/preprepare",
    "/scripts/prepare",
    "/scripts/postprepare",
    "/scripts/prepublish",
    "/scripts/prepublishOnly",
    "/scripts/publish",
    "/scripts/postpublish",
    "/scripts/prepack",
    "/scripts/postpack",
    "/scripts/dependencies",
    "/devDependencies/archgate",
    "/devDependencies/tsrs",
    "/devDependencies/typescript",
    "/devDependencies/@biomejs~1biome",
    "/devDependencies/vitest",
    "/devDependencies/c8",
    "/devDependencies/@vitest~1coverage-v8",
    "/devDependencies/knip",
    "/devDependencies/jscpd",
    "/devDependencies/@stryker-mutator~1core",
    "/devDependencies/@stryker-mutator~1vitest-runner",
    "/devDependencies/lefthook",
    "/devDependencies/@types~1node",
    "/dependencies/lefthook",
    "/optionalDependencies/lefthook",
  ]) {
    expect(pkg?.pointers, pointer).toContain(pointer);
  }
});

test("the effective Lefthook wrapper pins stage_fixed to false", () => {
  const effective = lefthookEffective() as { "pre-commit": { commands: { superman: { stage_fixed: boolean } } } };
  expect(effective["pre-commit"].commands.superman.stage_fixed).toBe(false);
  expect(lefthookTemplate()).toContain("stage_fixed: false");
});

test("the Lefthook wrapper pins no_auto_install and assert_lefthook_installed to true", () => {
  const effective = lefthookEffective() as {
    no_auto_install: boolean;
    assert_lefthook_installed: boolean;
  };
  expect(effective.no_auto_install).toBe(true);
  expect(effective.assert_lefthook_installed).toBe(true);
  const yaml = lefthookTemplate();
  expect(yaml).toContain("no_auto_install: true");
  expect(yaml).toContain("assert_lefthook_installed: true");
});

test("the runtime inventory grants env and the deno config is strict with no lock", () => {
  const runtime = JSON.parse(runtimeTemplate()) as { permissions: { env: boolean } };
  expect(runtime.permissions.env).toBe(true);
  const deno = JSON.parse(denoConfigTemplate()) as { compilerOptions: { strict: boolean }; lock: boolean };
  expect(deno.compilerOptions.strict).toBe(true);
  expect(deno.lock).toBe(false);
});

test("parseAppId trims whitespace and accepts only positive integers", () => {
  expect(parseAppId(" 123 ")).toBe(123);
  expect(parseAppId("123")).toBe(123);
  expect(parseAppId("  0 ")).toBeUndefined();
  expect(parseAppId(" 1.5 ")).toBeUndefined();
  expect(parseAppId(undefined)).toBeUndefined();
});

test("mergeAgents keeps every byte after the end marker even without a leading newline", () => {
  const existing = "<!-- superman:start -->\nbody\n<!-- superman:end -->tail\nmore\n";
  const merged = mergeAgents(existing);
  expect(merged).toBeDefined();
  expect(merged?.endsWith("tail\nmore\n")).toBe(true);
  expect(merged).not.toContain("tailmore");
});

// The version parser is a pure function, so its edge cases run without a
// process: a mutant of the pattern dies here in milliseconds, not in the
// end-to-end hook suite (G6 slow lane, PR #9 run 46964692538).
test.each<[string, string | undefined]>([
  ["2.2.2\n", "2.2.2"],
  ["lefthook version 2.2.2 (abc1234)\n", "2.2.2"],
  ["22.2.2\n", "22.2.2"],
  ["2.22.2\n", "2.22.2"],
  ["2.2.22\n", "2.2.22"],
  ["x2.2.2\n", undefined],
  ["2.2.2x\n", undefined],
  ["2.2\n", undefined],
  ["", undefined],
])("Lefthook's version output %j reads as %s", (output, version) => {
  expect(lefthookVersion(output)).toBe(version);
});

test("configTemplate and GEN-001 normalize whyAdrs consistently and escape TS literals safely", () => {
  const trailing = JSON.parse(configTemplate({ ...options(), whyAdrs: "docs/adr/" })) as {
    paths: { whyAdrs: string; protected: string[] };
  };
  expect(trailing.paths.whyAdrs).toBe("docs/adr");
  expect(trailing.paths.protected).not.toContain("/**");
  expect(trailing.paths.protected).toContain("docs/adr/**");

  const empty = JSON.parse(configTemplate({ ...options(), whyAdrs: "" })) as {
    paths: { whyAdrs: string; protected: string[] };
  };
  expect(empty.paths.whyAdrs).toBe("docs/adr");
  expect(empty.paths.protected).not.toContain("/**");
  expect(empty.paths.protected).toContain("docs/adr/**");

  const weirdDir = 'docs/"quoted"\\dir';
  expect(gen001AdrTemplate("docs/adr/")).toContain("Source: docs/adr/0001-record-decisions.md");
  const rules = gen001RulesTemplate(weirdDir);
  expect(rules).toContain(
    `description: ${JSON.stringify(`The first body line of an Archgate ADR is \`Source: ${weirdDir}/NNNN-slug.md\` and points to an existing file`)}`,
  );
  expect(rules).toContain(`message: ${JSON.stringify(`First body line must be \`Source: ${weirdDir}/NNNN-slug.md\``)}`);
  expect(rules).toContain(`fix: ${JSON.stringify(`Create the ${weirdDir} decision first, or fix the path`)}`);

  expect(isSafeRepoPath("")).toBe(false);
  expect(isSafeRepoPath(" docs/adr ")).toBe(false);
  expect(isSafeRepoPath("docs/adr ")).toBe(false);
  expect(isSafeRepoPath("docs/adr")).toBe(true);
  expect(normalizeAdrsDir("docs/adr//")).toBe("docs/adr");
  expect(normalizeAdrsDir("docs/adr///")).toBe("docs/adr");
});

test("lockTemplate includes deno and aligns with the repository lock pins", () => {
  const raw = lockTemplate();
  expect(raw.endsWith("\n")).toBe(true);
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  expect(validateSchema(parsed, readSchema("lock"))).toEqual([]);
  expect(parsed).toEqual({
    version: 1,
    pocock: {
      repo: "mattpocock/skills",
      sha: "59db609eb1e18aaf59b63284d0e52255aff0c63c",
      files: {},
    },
    overlay: {
      repo: "r3dlex/superman",
      version: "0.1.0",
      files: {},
    },
    tools: {
      deno: "2.9.8",
      archgate: "0.61.0",
      tsrs: "0.20.1-ts7.1.0-beta",
      biome: "2.6.4",
      trivy: "0.76.1",
      lefthook: "2.2.2",
      node: "26",
      pnpm: "12.16.1",
    },
  });
});
