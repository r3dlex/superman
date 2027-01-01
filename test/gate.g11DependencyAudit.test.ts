import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
  classifyG11DependencyEvidence,
  evaluateDenoAuditOutput,
  preflightDenoAudit,
} from "../src/gates/g11DependencyAudit.ts";

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRepo(entries: Record<string, string | { symlinkTo: string } | { dir: true } | { fifo: true }>): string {
  const root = mkdtempSync(join(tmpdir(), "superman-g11-dependency-"));
  tempDirs.push(root);
  for (const [rel, value] of Object.entries(entries)) {
    const full = join(root, rel);
    const parent = full.slice(0, full.lastIndexOf("/"));
    if (parent) mkdirSync(parent, { recursive: true });
    if (typeof value === "string") {
      writeFileSync(full, value, "utf8");
    } else if ("symlinkTo" in value) {
      symlinkSync(value.symlinkTo, full);
    } else if ("fifo" in value) {
      execFileSync("mkfifo", [full]);
    } else {
      mkdirSync(full, { recursive: true });
    }
  }
  return root;
}

const LOCK_NPM = JSON.stringify({
  version: "5",
  specifiers: { "npm:zod@^3.24.0": "3.24.2" },
  npm: { "zod@3.24.2": { integrity: "sha512-abc" } },
});
const NESTED_LOCK_NPM = JSON.stringify({
  version: "5",
  packages: {
    specifiers: { "npm:zod@^3.24.0": "3.24.2" },
    npm: { "zod@3.24.2": { integrity: "sha512-abc" } },
  },
});
const MANIFEST_NPM = JSON.stringify({ imports: { zod: "npm:zod@^3.24.0" } });

describe("ticket 178: G11 dependency evidence classification and Deno audit preflight", () => {
  test("classifies missing, absent, supported, manifest, and Deno evidence with nested traversal", () => {
    const missing = join(tmpdir(), `superman-g11-missing-${process.pid}-${Date.now()}`);
    expect(classifyG11DependencyEvidence(missing)).toEqual({ mode: "absence-only" });
    expect(classifyG11DependencyEvidence(tempRepo({ "README.md": "# docs\n" }))).toEqual({ mode: "absence-only" });

    for (const lock of [
      "pnpm-lock.yaml",
      "package-lock.json",
      "Cargo.lock",
      "pom.xml",
      "requirements.txt",
      "requirements-dev.txt",
      "requirements_prod.txt",
      "requirements.strict.txt",
    ]) {
      expect(classifyG11DependencyEvidence(tempRepo({ [lock]: "locked\n" }))).toEqual({ mode: "trivy-full" });
    }
    expect(classifyG11DependencyEvidence(tempRepo({ "requirementsfoo.txt": "x\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "myrequirements.txt": "x\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "requirements.txt.bak": "x\n" }))).toEqual({
      mode: "absence-only",
    });

    expect(classifyG11DependencyEvidence(tempRepo({ "Cargo.toml": "[package]\n" }))).toEqual({
      mode: "unbacked-manifest",
      file: "Cargo.toml",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "app.csproj": "<Project />\n" }))).toEqual({
      mode: "unbacked-manifest",
      file: "app.csproj",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "lib.fsproj": "<Project />\n" }))).toEqual({
      mode: "unbacked-manifest",
      file: "lib.fsproj",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "app.vbproj": "<Project />\n" }))).toEqual({
      mode: "unbacked-manifest",
      file: "app.vbproj",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "app.csproj.bak": "<Project />\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "app.fsproj.bak": "<Project />\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "nested/deeper/pyproject.toml": "[project]\n" }))).toEqual({
      mode: "unbacked-manifest",
      file: "nested/deeper/pyproject.toml",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "deno.json": MANIFEST_NPM }))).toEqual({
      mode: "deno-fallback",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "nested/import_map.json": "{}" }))).toEqual({
      mode: "deno-fallback",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "node_modules/Cargo.toml": "[package]\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ ".git/package.json": "{}\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "Cargo.toml": { dir: true } }))).toEqual({
      mode: "absence-only",
    });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "real.toml": "[package]\n", "Cargo.toml": { symlinkTo: "real.toml" } })),
    ).toEqual({ mode: "unbacked-manifest", file: "Cargo.toml" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "real.lock": LOCK_NPM, "deno.lock": { symlinkTo: "real.lock" } })),
    ).toEqual({ mode: "deno-fallback" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({ "real.lock": LOCK_NPM, "package-lock.json": { symlinkTo: "real.lock" } }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(classifyG11DependencyEvidence(tempRepo({ "Cargo.toml": { fifo: true } }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "deno.json": { fifo: true } }))).toEqual({
      mode: "absence-only",
    });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({ "package-lock.json": "{}", "Cargo.toml": "[package]\n", "deno.json": MANIFEST_NPM }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "Cargo.toml" });
    expect(classifyG11DependencyEvidence(tempRepo({ "Cargo.toml": "[package]\n", "deno.json": MANIFEST_NPM }))).toEqual(
      { mode: "unbacked-manifest", file: "Cargo.toml" },
    );
  });

  test("preflight rejects irregular, unreadable, non-object, unsupported, and zero-package Deno locks", () => {
    expect(preflightDenoAudit(tempRepo({ "deno.json": MANIFEST_NPM }))).toEqual({
      ok: false,
      reason: "G11: deno fallback dependency audit requires a regular non-empty deno.lock",
    });
    expect(preflightDenoAudit(tempRepo({ "deno.lock": { dir: true } }))).toEqual({
      ok: false,
      reason: "G11: deno.lock must be a regular non-empty file",
    });
    expect(preflightDenoAudit(tempRepo({ "deno.lock": "" }))).toEqual({
      ok: false,
      reason: "G11: deno.lock must be a regular non-empty file",
    });
    expect(preflightDenoAudit(tempRepo({ "deno.lock": "{ broken" }))).toEqual({
      ok: false,
      reason: "G11: deno.lock is not valid JSON",
    });
    expect(preflightDenoAudit(tempRepo({ "deno.lock": "[]" }))).toEqual({
      ok: false,
      reason: "G11: deno.lock must be a JSON object",
    });
    const symlinkRoot = tempRepo({ "real.lock": LOCK_NPM });
    symlinkSync(join(symlinkRoot, "real.lock"), join(symlinkRoot, "deno.lock"));
    expect(preflightDenoAudit(symlinkRoot)).toEqual({
      ok: false,
      reason: "G11: deno.lock must be a regular non-empty file",
    });

    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@3.24.2": {} },
            jsr: { "@std/path@1.0.0": {} },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock contains unsupported non-npm dependencies (jsr)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            packages: {
              specifiers: { "npm:zod@^3.24.0": "3.24.2" },
              npm: { "zod@3.24.2": {} },
              jsr: { "@std/path@1.0.0": {} },
            },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock contains unsupported non-npm dependencies (jsr)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@3.24.2": {} },
            redirects: { "https://example.test/a": "https://example.test/b" },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock contains unsupported non-npm dependencies (redirects)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2", "jsr:@std/path@^1.0.0": "1.0.0" },
            npm: { "zod@3.24.2": {} },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock contains unsupported non-npm dependencies (specifier jsr:@std/path@^1.0.0)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@3.24.2": {} },
            jsr: {},
            remote: {},
            redirects: {},
          }),
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: {},
          }),
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.lock contains zero audited npm packages" });
    expect(preflightDenoAudit(tempRepo({ "deno.lock": JSON.stringify({ version: "5" }) }))).toEqual({
      ok: false,
      reason: "G11: deno.lock contains zero audited npm packages",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": NESTED_LOCK_NPM,
          "deno.json": MANIFEST_NPM,
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            packages: {
              specifiers: { "npm:zod@^3.24.0": "3.24.2" },
              npm: { "zod@3.24.2": {}, "react@19.0.0": {} },
            },
          }),
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 2 });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@3.24.2": {} },
            jsr: {},
            packages: { jsr: { "@std/path@1.0.0": {} } },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock contains unsupported non-npm dependencies (jsr)",
    });
  });

  test("manifest freshness rejects import maps, irregular manifests, malformed JSON, and stale or unsupported targets", () => {
    const lock = { "deno.lock": NESTED_LOCK_NPM };
    expect(preflightDenoAudit(tempRepo({ ...lock, "import_map.json": "{}" }))).toEqual({
      ok: false,
      reason: "G11: unsupported deno import map import_map.json cannot be audited by deno audit",
    });
    expect(preflightDenoAudit(tempRepo({ ...lock, "import-map.json": "{}" }))).toEqual({
      ok: false,
      reason: "G11: unsupported deno import map import-map.json cannot be audited by deno audit",
    });

    const manifestSymlinkRoot = tempRepo({ ...lock, "real.json": MANIFEST_NPM });
    symlinkSync(join(manifestSymlinkRoot, "real.json"), join(manifestSymlinkRoot, "deno.json"));
    expect(preflightDenoAudit(manifestSymlinkRoot)).toEqual({
      ok: false,
      reason: "G11: deno.json must be a regular file",
    });
    expect(preflightDenoAudit(tempRepo({ ...lock, "deno.json": { dir: true } }))).toEqual({
      ok: false,
      reason: "G11: deno.json must be a regular file",
    });
    expect(preflightDenoAudit(tempRepo({ ...lock, "deno.json": "{ broken" }))).toEqual({
      ok: false,
      reason: "G11: deno.json is not valid JSON",
    });
    expect(preflightDenoAudit(tempRepo({ ...lock, "deno.json": "[]" }))).toEqual({
      ok: false,
      reason: "G11: deno.json must be a JSON object",
    });
    expect(preflightDenoAudit(tempRepo({ ...lock, "deno.json": JSON.stringify({ importMap: "x" }) }))).toEqual({
      ok: false,
      reason: "G11: deno.json importMap cannot be audited by deno audit",
    });
    expect(
      preflightDenoAudit(
        tempRepo({ ...lock, "deno.json": JSON.stringify({ imports: { std: "https://deno.land/std" } }) }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.json contains unsupported non-npm dependency https://deno.land/std",
    });
    expect(
      preflightDenoAudit(tempRepo({ ...lock, "deno.json": JSON.stringify({ imports: { zod: "npm:zod@^4.0.0" } }) })),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock is out of date with deno.json (missing specifier npm:zod@^4.0.0)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.json": JSON.stringify({
            imports: { empty: "", number: 1 },
            scopes: {
              "": { zod: "npm:zod@^3.24.0", ignored: null },
              irregular: "not-an-object",
            },
          }),
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.json": JSON.stringify({ scopes: { nested: { slack: "https://example.test/slack" } } }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.json contains unsupported non-npm dependency https://example.test/slack",
    });

    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.jsonc": `{
            // line comment
            "imports": { "zod": "npm:zod@^3.24.0", },
            /* block comment */
            "scopes": { "": { "zod": "npm:zod@^3.24.0", }, },
            "note": "http://example.test/a//b/*c*/ \\" // still a string",
            "lock": ["ts",],
          }`,
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.jsonc": `${MANIFEST_NPM}// trailing comment without newline`,
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.jsonc": `${MANIFEST_NPM}/* trailing block comment */`,
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.jsonc": `{"imports": {"zod": "npm:zod@^3.24.0"},/* ** / path */"scopes": {"": {"zod": "npm:zod@^3.24.0"}},// tail
"lock": []}`,
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.jsonc": `{"imports": {"zod": "npm:zod@^3.24.0"}, "note": "\\"quoted\\"", // after
"lock": []}`,
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.jsonc": '{"\\"quoted": 1 // tail\n}',
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.jsonc": '{"imports": {} * comment */}',
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.jsonc is not valid JSON" });

    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.json": JSON.stringify({ imports: { zod: "npm:zod@^3.24.0" } }),
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.jsonc": '{"imports": {"zod": "npm:zod@^3.24.0"}/}',
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.jsonc is not valid JSON" });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.jsonc": '{"imports": {"zod": "npm:zod@^3.24.0"}} /}',
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.jsonc is not valid JSON" });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.jsonc": '{"imports": {"zod": "npm:zod@^3.24.0"}}//',
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
  });

  test("evaluateDenoAuditOutput reports nonzero, empty, zero-audited, and positive evidence", () => {
    expect(evaluateDenoAuditOutput("\n  first problem  \nsecond\n", 1, 2)).toEqual({
      ok: false,
      reason: "G11: deno audit exited 1: first problem  ",
    });
    expect(evaluateDenoAuditOutput("   \n", 2, 2)).toEqual({
      ok: false,
      reason: "G11: deno audit exited 2: nonzero exit",
    });
    expect(evaluateDenoAuditOutput("   \n", null, 2)).toEqual({
      ok: false,
      reason: "G11: deno audit exited null: nonzero exit",
    });
    expect(evaluateDenoAuditOutput("  \n\t", 0, 2)).toEqual({
      ok: false,
      reason: "G11: deno audit produced no audit evidence",
    });
    expect(evaluateDenoAuditOutput("0 packages audited\n", 0, 2)).toEqual({
      ok: false,
      reason: "G11: deno audit reported zero audited packages",
    });
    expect(evaluateDenoAuditOutput("0 Dependencies\tAudited", 0, 2)).toEqual({
      ok: false,
      reason: "G11: deno audit reported zero audited packages",
    });
    expect(evaluateDenoAuditOutput("0   packages audited", 0, 2)).toEqual({
      ok: false,
      reason: "G11: deno audit reported zero audited packages",
    });
    expect(evaluateDenoAuditOutput("0 packages   audited", 0, 2)).toEqual({
      ok: false,
      reason: "G11: deno audit reported zero audited packages",
    });
    expect(evaluateDenoAuditOutput("10 packages audited\nNo vulnerabilities found.", 0, 2)).toEqual({
      ok: false,
      reason: "G11: deno audit reported 10 audited packages but preflight verified 2",
    });
    expect(evaluateDenoAuditOutput("Audited 1 package. No vulnerabilities found.", 0, 1)).toEqual({
      ok: true,
      auditedPackages: 1,
    });
  });

  test("classifies recognized ecosystem manifests and locks with per-ecosystem backing and workspace roots", () => {
    for (const manifest of [
      "Podfile",
      "deps.edn",
      "project.clj",
      "Project.toml",
      "flake.nix",
      "vcpkg.json",
      "setup.py",
      "setup.cfg",
      "tox.ini",
      "gems.rb",
      "rebar.config",
      "DESCRIPTION",
      "packages.config",
      "paket.dependencies",
      "main.cabal",
      "pkg.rockspec",
    ]) {
      expect(classifyG11DependencyEvidence(tempRepo({ [manifest]: "x\n" }))).toEqual({
        mode: "unbacked-manifest",
        file: manifest,
      });
    }
    expect(classifyG11DependencyEvidence(tempRepo({ "Podfile.lock": "x\n" }))).toEqual({
      mode: "unsupported-lockfile",
      file: "Podfile.lock",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "Manifest.toml": "x\n" }))).toEqual({
      mode: "unsupported-lockfile",
      file: "Manifest.toml",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "Podfile.lock": "x\n", "deno.json": MANIFEST_NPM }))).toEqual({
      mode: "unsupported-lockfile",
      file: "Podfile.lock",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "package-lock.json": "{}", "Podfile.lock": "x\n" }))).toEqual({
      mode: "trivy-full",
    });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({ "package.json": "{}", "package-lock.json": "{}", "packages/a/package.json": "{}" }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({ "Cargo.toml": "[package]\n", "Cargo.lock": "version = 4\n", "crates/a/Cargo.toml": "[package]\n" }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "sub/package-lock.json": "{}", "sub/Cargo.toml": "[package]\n" })),
    ).toEqual({ mode: "unbacked-manifest", file: "sub/Cargo.toml" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "package-lock.json": "{}", "sub/Cargo.toml": "[package]\n" })),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "app.vbproj": "<Project />\n", "packages.lock.json": "{}" })),
    ).toEqual({ mode: "trivy-full" });
  });

  test("preflight inspects every lock section location and every discovered Deno manifest", () => {
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@3.24.2": {} },
            packages: { remote: { "https://example.test/mod.ts": "abc" } },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock contains unsupported non-npm dependencies (remote)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@3.24.2": {} },
            packages: { redirects: { "https://example.test/a": "https://example.test/b" } },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock contains unsupported non-npm dependencies (redirects)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: {},
            packages: { specifiers: { "jsr:@std/path@^1.0.0": "1.0.0" }, npm: { "zod@3.24.2": {} } },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock contains unsupported non-npm dependencies (specifier jsr:@std/path@^1.0.0)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@3.24.2": {} },
            packages: { specifiers: { "npm:chalk@^5.0.0": "5.0.0" }, npm: { "zod@3.24.2": {} } },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock has conflicting top-level and packages.specifiers sections",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: {},
            packages: { npm: { "zod@3.24.2": {} } },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock has conflicting top-level and packages.npm sections",
    });
    const lock = { "deno.lock": NESTED_LOCK_NPM };
    expect(preflightDenoAudit(tempRepo({ ...lock, "nested/import_map.json": "{}" }))).toEqual({
      ok: false,
      reason: "G11: unsupported deno import map nested/import_map.json cannot be audited by deno audit",
    });
    expect(preflightDenoAudit(tempRepo({ ...lock, "nested/deno.lock": NESTED_LOCK_NPM }))).toEqual({
      ok: false,
      reason: "G11: nested deno.lock nested/deno.lock cannot be audited by deno audit --lock deno.lock",
    });
    expect(
      preflightDenoAudit(
        tempRepo({ ...lock, "nested/deno.json": JSON.stringify({ imports: { std: "https://deno.land/std" } }) }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: nested/deno.json contains unsupported non-npm dependency https://deno.land/std",
    });
    expect(
      preflightDenoAudit(
        tempRepo({ ...lock, "nested/deno.json": JSON.stringify({ imports: { chalk: "npm:chalk@^5.0.0" } }) }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock is out of date with nested/deno.json (missing specifier npm:chalk@^5.0.0)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({ ...lock, "nested/deno.json": JSON.stringify({ imports: { zod: "npm:zod@^3.24.0" } }) }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
  });

  test("evaluateDenoAuditOutput requires a reported count matching the preflight verified count", () => {
    expect(evaluateDenoAuditOutput("No vulnerabilities found.\n", 0, 1)).toEqual({
      ok: false,
      reason: "G11: deno audit output does not report an audited package count",
    });
    expect(evaluateDenoAuditOutput("Audited 3 packages.\n", 0, 1)).toEqual({
      ok: false,
      reason: "G11: deno audit reported 3 audited packages but preflight verified 1",
    });
    expect(evaluateDenoAuditOutput("Audited 2 packages. 3 packages audited\n", 0, 2)).toEqual({
      ok: false,
      reason: "G11: deno audit output reports conflicting audited package counts",
    });
    expect(evaluateDenoAuditOutput("Audited 2 packages. No vulnerabilities found.\n", 0, 2)).toEqual({
      ok: true,
      auditedPackages: 2,
    });
  });

  test("anchors manifest suffixes and scopes workspace root locks to strict ancestors", () => {
    expect(classifyG11DependencyEvidence(tempRepo({ "main.cabal.bak": "x\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "pkg.rockspec.tmp": "x\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "foo/package-lock.json": "{}", "foobar/Cargo.toml": "[package]\n" })),
    ).toEqual({ mode: "unbacked-manifest", file: "foobar/Cargo.toml" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "foo/package-lock.json": "{}", "bar/Cargo.toml": "[package]\n" })),
    ).toEqual({ mode: "unbacked-manifest", file: "bar/Cargo.toml" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "sub/package-lock.json": "{}", "sub/Cargo.toml": "[package]\n" })),
    ).toEqual({ mode: "unbacked-manifest", file: "sub/Cargo.toml" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "sub/package-lock.json": "{}", "sub/package.json": "{}" })),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({ "sub/package-lock.json": "{}", "sub/nested/Cargo.toml": "[package]\n" }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "sub/Cargo.lock": "v\n", "sub/nested/Cargo.toml": "[package]\n" })),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "sub/Cargo.lock": "v\n", "other/Cargo.toml": "[package]\n" })),
    ).toEqual({ mode: "unbacked-manifest", file: "other/Cargo.toml" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "package-lock.json": "{}",
          "other/Gemfile.lock": "LOCK\n",
          "sub/Cargo.toml": "[package]\n",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(classifyG11DependencyEvidence(tempRepo({ "z/package.json": "{}", "a/package.json": "{}" }))).toEqual({
      mode: "unbacked-manifest",
      file: "a/package.json",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "package.json": "{}", "sub/package-lock.json": "{}" }))).toEqual({
      mode: "unbacked-manifest",
      file: "package.json",
    });
  });

  test("rejects malformed supported lock sections and accepts equal nested sections", () => {
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@3.24.2": {} },
            jsr: "bad",
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock contains unsupported non-npm dependencies (jsr)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            packages: { jsr: "bad", specifiers: { "npm:zod@^3.24.0": "3.24.2" }, npm: { "zod@3.24.2": {} } },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock contains unsupported non-npm dependencies (jsr)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@3.24.2": {} },
            remote: [],
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock contains unsupported non-npm dependencies (remote)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            packages: { redirects: "bad", specifiers: { "npm:zod@^3.24.0": "3.24.2" }, npm: { "zod@3.24.2": {} } },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock contains unsupported non-npm dependencies (redirects)",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            packages: {
              specifiers: { "npm:zod@^3.24.0": "3.24.2" },
              npm: { "zod@3.24.2": {} },
              jsr: {},
              remote: {},
              redirects: {},
            },
          }),
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({ version: "5", specifiers: [], npm: { "zod@3.24.2": {} } }),
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.lock specifiers section must be an object" });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            packages: { specifiers: [], npm: { "zod@3.24.2": {} } },
          }),
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.lock specifiers section must be an object" });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: [],
          }),
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.lock npm section must be an object" });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            packages: { specifiers: { "npm:zod@^3.24.0": "3.24.2" }, npm: [] },
          }),
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.lock npm section must be an object" });
    const specifiers = { "npm:zod@^3.24.0": "3.24.2" };
    const npm = {
      "zod@3.24.2": {
        integrity: "sha512-abc",
        dependencies: ["a", "b"],
        meta: { nested: { flag: true, count: 2, empty: null } },
      },
    };
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({ version: "5", specifiers, npm, packages: { specifiers, npm } }),
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
  });

  test("ignores lock-only keys when validating manifests and accepts count phrasing variants", () => {
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@3.24.2": {} },
            importMap: {},
          }),
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(evaluateDenoAuditOutput("12 packages audited\n", 0, 12)).toEqual({ ok: true, auditedPackages: 12 });
    expect(evaluateDenoAuditOutput("1 package audited\n", 0, 1)).toEqual({ ok: true, auditedPackages: 1 });
    expect(evaluateDenoAuditOutput("3 dependencies audited\n", 0, 3)).toEqual({ ok: true, auditedPackages: 3 });
    expect(evaluateDenoAuditOutput("Audited 12 packages\n", 0, 12)).toEqual({ ok: true, auditedPackages: 12 });
    expect(evaluateDenoAuditOutput("Audited   3 packages\n", 0, 3)).toEqual({ ok: true, auditedPackages: 3 });
    expect(evaluateDenoAuditOutput("Audited 3   packages\n", 0, 3)).toEqual({ ok: true, auditedPackages: 3 });
  });
});
