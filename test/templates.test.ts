import { expect, test } from "vitest";
import { canonicalJson } from "../src/canonicalJson.ts";
import { matchesAny } from "../src/glob.ts";
import { mergeAgents } from "../src/templates/agents.ts";
import { type ConfigOptions, configTemplate } from "../src/templates/config.ts";
import { parseAppId } from "../src/templates/identity.ts";
import { lefthookEffective, lefthookTemplate, lefthookVersion } from "../src/templates/lefthook.ts";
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

test("canonicalJson sorts keys and handles arrays and null", () => {
  expect(canonicalJson({ b: 2, a: 1 })).toBe('{"a":1,"b":2}');
  expect(canonicalJson([1, "a"])).toBe('[1,"a"]');
  expect(canonicalJson(null)).toBe("null");
});

test("the ts config enables knip, jscpd and a strict archgate", () => {
  const gates = JSON.parse(configTemplate(options())) as { gates: Record<string, unknown> };
  expect((gates.gates.knip as { enabled: boolean }).enabled).toBe(true);
  expect((gates.gates.jscpd as { enabled: boolean }).enabled).toBe(true);
  expect((gates.gates.archgate as { strict: boolean }).strict).toBe(true);
});

test("the polyglot config disables knip but keeps jscpd and a strict archgate", () => {
  const gates = JSON.parse(configTemplate(options("polyglot"))) as { gates: Record<string, unknown> };
  expect((gates.gates.knip as { enabled: boolean }).enabled).toBe(false);
  expect((gates.gates.jscpd as { enabled: boolean }).enabled).toBe(true);
  expect((gates.gates.archgate as { strict: boolean }).strict).toBe(true);
});

test("the generated protected list covers every Lefthook config shape", () => {
  const config = JSON.parse(configTemplate(options())) as { paths: { protected: string[] } };
  const protectedPaths = config.paths.protected;
  expect(matchesAny(protectedPaths, "lefthook.yml")).toBe(true);
  expect(matchesAny(protectedPaths, ".lefthook-local.yml")).toBe(true);
  expect(matchesAny(protectedPaths, ".config/lefthook.yml")).toBe(true);
  expect(matchesAny(protectedPaths, ".config/lefthook/main.yml")).toBe(true);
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
