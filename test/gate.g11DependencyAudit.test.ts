import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import {
  classifyG11DependencyEvidence,
  evaluateDenoAuditOutput,
  preflightDenoAudit,
  resolveG11DenoPin,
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
    expect(classifyG11DependencyEvidence(tempRepo({ "requirementsfoo.txt": "plain notes\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "myrequirements.txt": "plain notes\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "requirements.txt.bak": "x\n" }))).toEqual({
      mode: "unrecognized-dependency-file",
      file: "requirements.txt.bak",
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
    expect(classifyG11DependencyEvidence(tempRepo({ "app.csproj.md": "# project notes\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "app.csproj.bak": "<Project />\n" }))).toEqual({
      mode: "unrecognized-dependency-file",
      file: "app.csproj.bak",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "app.fsproj.bak": "<Project />\n" }))).toEqual({
      mode: "unrecognized-dependency-file",
      file: "app.fsproj.bak",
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
      mode: "unrecognized-dependency-file",
      file: "Cargo.toml",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "deno.json": { fifo: true } }))).toEqual({
      mode: "unrecognized-dependency-file",
      file: "deno.json",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "package-lock.json": "{}", "deno.json": MANIFEST_NPM }))).toEqual({
      mode: "trivy-and-deno",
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
            "exclude": ["ts",],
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
"exclude": []}`,
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.jsonc": `{"imports": {"zod": "npm:zod@^3.24.0"}, "note": "\\"quoted\\"", // after
"exclude": []}`,
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          ...lock,
          "deno.jsonc": '{"\\"quoted": 1, "imports": {"zod": "npm:zod@^3.24.0"} // tail\n}',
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
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock is out of date (stale specifier npm:zod@^3.24.0 not declared in deno manifests)",
    });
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
      mode: "unsupported-lockfile",
      file: "Podfile.lock",
    });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "package.json": JSON.stringify({ workspaces: ["packages/*"] }),
          "package-lock.json": "{}",
          "packages/a/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({ "package.json": "{}", "package-lock.json": "{}", "packages/a/package.json": "{}" }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "packages/a/package.json" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\n',
          "Cargo.lock": "version = 4\n",
          "crates/a/Cargo.toml": "[package]\n",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({ "Cargo.toml": "[package]\n", "Cargo.lock": "version = 4\n", "crates/a/Cargo.toml": "[package]\n" }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "crates/a/Cargo.toml" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "sub/package-lock.json": "{}", "sub/Cargo.toml": "[package]\n" })),
    ).toEqual({ mode: "unbacked-manifest", file: "sub/Cargo.toml" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "package-lock.json": "{}", "sub/Cargo.toml": "[package]\n" })),
    ).toEqual({ mode: "unbacked-manifest", file: "sub/Cargo.toml" });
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

  test("evaluateDenoAuditOutput requires clean Deno confirmation or a matching preflight package count", () => {
    expect(evaluateDenoAuditOutput("No known vulnerabilities found\n", 0, 2)).toEqual({
      ok: true,
      auditedPackages: 2,
    });
    expect(evaluateDenoAuditOutput("No known vulnerabilities found.\n\n", 0, 1)).toEqual({
      ok: true,
      auditedPackages: 1,
    });
    expect(evaluateDenoAuditOutput("No known vulnerabilities found\n", 0, 0)).toEqual({
      ok: false,
      reason: "G11: deno audit reported zero audited packages",
    });
    expect(evaluateDenoAuditOutput("No vulnerabilities found.\n", 0, 1)).toEqual({
      ok: false,
      reason: "G11: deno audit output does not confirm a clean audit",
    });
    expect(evaluateDenoAuditOutput("No known vulnerabilities found\nUnexpected extra line\n", 0, 1)).toEqual({
      ok: false,
      reason: "G11: deno audit output does not confirm a clean audit",
    });
    for (const findingText of [
      "  Found 1 vulnerability  \nAudited 1 package.\n",
      "Found 2 vulnerabilities\n",
      "Audited 1 package.\n  Severity: high  \n",
      "Audited 1 package.\n  Vulnerable: <1.2.3  \n",
    ]) {
      expect(evaluateDenoAuditOutput(findingText, 0, 1)).toEqual({
        ok: false,
        reason: "G11: deno audit output reported vulnerability findings",
      });
    }
    expect(evaluateDenoAuditOutput("Found 1 package\nAudited 1 package.\n", 0, 1)).toEqual({
      ok: true,
      auditedPackages: 1,
    });
    expect(evaluateDenoAuditOutput("Notice: Severity: low\nAudited 1 package.\n", 0, 1)).toEqual({
      ok: true,
      auditedPackages: 1,
    });
    expect(evaluateDenoAuditOutput("Notice: Vulnerable: none\nAudited 1 package.\n", 0, 1)).toEqual({
      ok: true,
      auditedPackages: 1,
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

  test("anchors manifest suffixes and scopes workspace root locks to declared same-ecosystem workspaces", () => {
    expect(classifyG11DependencyEvidence(tempRepo({ "main.cabal.md": "# notes\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "pkg.rockspec.md": "# notes\n" }))).toEqual({
      mode: "absence-only",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "main.cabal.bak": "x\n" }))).toEqual({
      mode: "unrecognized-dependency-file",
      file: "main.cabal.bak",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "pkg.rockspec.tmp": "x\n" }))).toEqual({
      mode: "unrecognized-dependency-file",
      file: "pkg.rockspec.tmp",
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
    ).toEqual({ mode: "unbacked-manifest", file: "sub/nested/Cargo.toml" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "sub/Cargo.lock": "v\n", "sub/nested/Cargo.toml": "[package]\n" })),
    ).toEqual({ mode: "unbacked-manifest", file: "sub/nested/Cargo.toml" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "sub/Cargo.toml": '[workspace]\nmembers = ["nested"]\n',
          "sub/Cargo.lock": "v\n",
          "sub/nested/Cargo.toml": "[package]\n",
        }),
      ),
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
    ).toEqual({ mode: "unbacked-manifest", file: "sub/Cargo.toml" });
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

  test("fails closed on unrecognized dependency files and preserves docs-only and locked code repositories", () => {
    for (const manifest of [
      "environment.yml",
      "environment.yaml",
      "conda.yml",
      "conda.yaml",
      "pixi.toml",
      "build.sbt",
    ]) {
      expect(classifyG11DependencyEvidence(tempRepo({ [manifest]: "name: demo\n" }))).toEqual({
        mode: "unbacked-manifest",
        file: manifest,
      });
      expect(
        classifyG11DependencyEvidence(tempRepo({ "package-lock.json": "{}", [manifest]: "name: demo\n" })),
      ).toEqual({
        mode: "unbacked-manifest",
        file: manifest,
      });
    }
    for (const lock of ["renv.lock", "pdm.lock", "pixi.lock", "nimble.lock", "packrat.lock", "conda-lock.yml"]) {
      expect(classifyG11DependencyEvidence(tempRepo({ [lock]: "{}\n" }))).toEqual({
        mode: "unsupported-lockfile",
        file: lock,
      });
      expect(classifyG11DependencyEvidence(tempRepo({ "package-lock.json": "{}", [lock]: "{}\n" }))).toEqual({
        mode: "unsupported-lockfile",
        file: lock,
      });
    }
    for (const [file, content] of [
      ["custom.lock", "{}\n"],
      ["custom-lock.json", "{}\n"],
      ["deps.lock.yaml", "{}\n"],
      ["mystery.toml", "[deps]\na = '1.0'\n"],
      ["custom.yaml", "packages:\n  - foo\n"],
      ["custom.json", '{"deps":{"a":"1.0"}}\n'],
      ["Makefile", "all:\n\techo ok\n"],
      ["Dockerfile", "FROM scratch\n"],
      ["src/app.py", "import requests\n"],
      ["CMakeLists.txt", "cmake_minimum_required(VERSION 3.20)\n"],
      ["constraints.txt", "urllib3==2.2.0\n"],
      ["deps.txt", "# comment\nrequests==2.31.0\n"],
      ["reqs.txt", "-r base.txt\n"],
      ["vcs.txt", "git+https://example.test/repo.git\n"],
    ] as const) {
      expect(classifyG11DependencyEvidence(tempRepo({ [file]: content }))).toEqual({
        mode: "unrecognized-dependency-file",
        file,
      });
    }
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "README.md": "# Guide\n",
          "docs/overview.mdx": "# Overview\n",
          "docs/notes.txt": "# Heading\nPlain documentation text.\n",
          "docs/diagram.svg": "<svg />\n",
          LICENSE: "MIT\n",
          CODEOWNERS: "* @octo\n",
          ".gitignore": "node_modules/\n",
          "superman.config.json": '{"version":1}\n',
          "superman.lock.json": '{"version":1}\n',
          ".superman/runtime.json": '{"version":1}\n',
          ".superman/deno.json": '{"compilerOptions":{"strict":true},"imports":{},"lock":false}\n',
          ".superman/comment-baselines.json": '{"version":1}\n',
          ".superman/vault/vault.json": '{"version":1}\n',
          ".superman/ci/bootstrap.json": '{"tools":{}}\n',
          ".superman/hooks/pre-commit": "const s = 0;\n",
          ".archgate/config.json": "{}\n",
          ".archgate/adrs/GEN-001.rules.ts": "export default { rules: {} };\n",
          "lefthook.yml": "pre-commit:\n  commands: {}\n",
          ".github/workflows/ci.yml": "name: ci\non: push\njobs:\n  build:\n    runs-on: ubuntu-latest\n",
          "apm.yml": 'name: docs\nversion: "0.1.0"\ndescription: Docs\nauthor: octo\nlicense: MIT\n',
          "apm.lock.yaml": 'lockfile_version: "1"\ndependencies: []\n',
        }),
      ),
    ).toEqual({ mode: "absence-only" });
    expect(classifyG11DependencyEvidence(process.cwd())).toEqual({ mode: "trivy-full" });
  });

  test("validates Deno manifest-lock resolved npm mappings, version satisfaction, and stale extra specifiers", () => {
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.json": MANIFEST_NPM,
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.9" },
            npm: { "zod@3.24.2": {} },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock specifier npm:zod@^3.24.0 resolves to missing npm package zod@3.24.9",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.json": MANIFEST_NPM,
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "4.0.0" },
            npm: { "zod@4.0.0": {} },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock specifier npm:zod@^3.24.0 resolution 4.0.0 does not satisfy ^3.24.0",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.json": MANIFEST_NPM,
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2", "npm:chalk@^5.0.0": "5.3.0" },
            npm: { "zod@3.24.2": {}, "chalk@5.3.0": {} },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock is out of date (stale specifier npm:chalk@^5.0.0 not declared in deno manifests)",
    });

    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: {},
            npm: { "zod@3.24.2": {} },
          }),
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.lock contains no specifiers for audited npm packages" });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@bad": {} },
          }),
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.lock contains invalid npm package entry zod@bad" });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@3.24.2": "bad" },
          }),
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.lock contains invalid npm package entry zod@3.24.2" });
    for (const badSpec of ["npm:", "npm:@scope", "npm:@scope/", "npm:zod@", "npm:zod@   ", "npm:zod@^3.24.0/v4"]) {
      expect(
        preflightDenoAudit(
          tempRepo({
            "deno.lock": JSON.stringify({
              version: "5",
              specifiers: { [badSpec]: "3.24.2" },
              npm: { "zod@3.24.2": {} },
            }),
          }),
        ),
      ).toEqual({ ok: false, reason: `G11: deno.lock contains invalid npm specifier ${badSpec}` });
    }
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "   " },
            npm: { "zod@3.24.2": {} },
          }),
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.lock specifier npm:zod@^3.24.0 must map to a non-empty resolution" });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "npm:other@3.24.2" },
            npm: { "other@3.24.2": {} },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock specifier npm:zod@^3.24.0 resolves to missing npm package zod@npm:other@3.24.2",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.json": JSON.stringify({ lock: false, imports: { zod: "npm:zod@^3.24.0" } }),
          "deno.lock": LOCK_NPM,
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.json disables deno.lock" });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.json": JSON.stringify({ imports: { zod: "npm:zod@" } }),
          "deno.lock": LOCK_NPM,
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.json contains invalid npm dependency npm:zod@" });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.json": JSON.stringify({ imports: { zod: "npm:@scope/pkg@^1.2.0/sub" } }),
          "nested/deno.jsonc": JSON.stringify({ imports: { chalk: "npm:chalk@5" } }),
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:@scope/pkg@^1.2.0": "npm:@scope/pkg@1.2.3_peer@1.0.0", "npm:chalk@5": "5.3.0" },
            npm: { "@scope/pkg@1.2.3_peer@1.0.0": {}, "chalk@5.3.0": {} },
          }),
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 2 });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.json": JSON.stringify({ imports: { z: "npm:zod@^3.0.0", a: "npm:a@^1.0.0" } }),
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: {
              "npm:zod@^3.0.0": "3.1.0",
              "npm:z-extra@^1.0.0": "1.0.0",
              "npm:a@^1.0.0": "1.0.0",
              "npm:b-extra@^1.0.0": "1.0.0",
            },
            npm: { "zod@3.1.0": {}, "z-extra@1.0.0": {}, "a@1.0.0": {}, "b-extra@1.0.0": {} },
          }),
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock is out of date (stale specifier npm:b-extra@^1.0.0 not declared in deno manifests)",
    });

    for (const [req, okVer, badVer] of [
      [undefined, "1.2.3", "1.2.3-alpha.1"],
      ["*", "1.2.3", "1.2.3-alpha.1"],
      ["x", "0.0.1", "0.0.1-alpha"],
      ["X", "2.0.0", "2.0.0-rc.1"],
      ["3.24.2", "3.24.2", "3.24.1"],
      ["=3.24.2", "3.24.2", "3.24.3"],
      ["^0.2.3", "0.2.9", "0.3.0"],
      ["^0.0.3", "0.0.3", "0.0.4"],
      ["^0.0.0", "0.0.0", "0.0.1"],
      ["^3", "3.9.0", "4.0.0"],
      ["^1.2", "1.9.0", "2.0.0"],
      ["^0.2", "0.2.5", "0.3.0"],
      ["^0.x", "0.9.0", "1.0.0"],
      ["~3.24.2", "3.24.9", "3.25.0"],
      ["~3.24", "3.24.5", "3.25.0"],
      ["~3", "3.9.0", "4.0.0"],
      ["~3.x", "3.4.0", "4.0.0"],
      ["3.x", "3.5.0", "4.0.0"],
      ["3.24.x", "3.24.8", "3.25.0"],
      ["3.24.*", "3.24.0", "3.23.9"],
      ["3.24", "3.24.1", "3.25.0"],
      [">=1.2.0 <2.0.0", "1.2.0", "1.1.9"],
      [">1.2.0 <=2.0.0", "2.0.0", "1.2.0"],
      ["1.0.0 - 2.0.0", "1.5.0", "2.0.1"],
      ["^1.0.0 || ^3.0.0", "3.1.0", "2.5.0"],
      ["^1.2.3-alpha.2", "1.2.3-alpha.10", "1.2.3-alpha.1"],
      ["^1.2.3-2", "1.2.3-10", "1.2.3-1"],
      ["^1.2.3-1", "1.2.3-alpha", "2.0.0-alpha"],
      ["^1.2.3-alpha", "1.2.3-alpha.1", "1.2.4-alpha"],
      [">=1.2.3-alpha.1 <1.2.3", "1.2.3-beta", "1.2.3"],
      ["^1.2.3-beta", "1.2.3", "1.2.3-alpha"],
    ] as const) {
      const specKey = req === undefined ? "npm:zod" : `npm:zod@${req}`;
      expect(
        preflightDenoAudit(
          tempRepo({
            "deno.lock": JSON.stringify({
              version: "5",
              specifiers: { [specKey]: okVer },
              npm: { [`zod@${okVer}`]: {} },
            }),
          }),
        ),
      ).toEqual({ ok: true, auditedPackages: 1 });
      expect(
        preflightDenoAudit(
          tempRepo({
            "deno.lock": JSON.stringify({
              version: "5",
              specifiers: { [specKey]: badVer },
              npm: { [`zod@${badVer}`]: {} },
            }),
          }),
        ).ok,
      ).toBe(false);
    }
    for (const invalidRange of ["^bad", "~bad", ">=bad", "|| ^1.0.0", "not-a-semver"]) {
      expect(
        preflightDenoAudit(
          tempRepo({
            "deno.lock": JSON.stringify({
              version: "5",
              specifiers: { [`npm:zod@${invalidRange}`]: "1.0.0" },
              npm: { "zod@1.0.0": {} },
            }),
          }),
        ).ok,
      ).toBe(false);
    }
  });

  test("covers every lock, manifest, workspace, dotnet, and governance classification boundary", () => {
    const ecosystemPairs: ReadonlyArray<[string, string]> = [
      ["package.json", "pnpm-lock.yaml"],
      ["package.json", "package-lock.json"],
      ["package.json", "npm-shrinkwrap.json"],
      ["package.json", "yarn.lock"],
      ["package.json", "bun.lock"],
      ["package.json", "bun.lockb"],
      ["Cargo.toml", "Cargo.lock"],
      ["mix.exs", "mix.lock"],
      ["rebar.config", "rebar.lock"],
      ["pyproject.toml", "poetry.lock"],
      ["Pipfile", "Pipfile.lock"],
      ["setup.py", "uv.lock"],
      ["setup.cfg", "requirements.txt"],
      ["tox.ini", "requirements-dev.txt"],
      ["composer.json", "composer.lock"],
      ["Gemfile", "Gemfile.lock"],
      ["gems.rb", "gems.locked"],
      ["build.gradle", "gradle.lockfile"],
      ["build.gradle.kts", "gradle.lockfile"],
      ["packages.config", "packages.lock.json"],
      ["Directory.Packages.props", "packages.lock.json"],
      ["Package.swift", "Package.resolved"],
      ["pubspec.yaml", "pubspec.lock"],
      ["conanfile.txt", "conan.lock"],
      ["conanfile.py", "conan.lock"],
      ["stack.yaml", "stack.yaml.lock"],
      ["cabal.project", "cabal.project.freeze"],
      ["lib.cabal", "cabal.project.freeze"],
    ];
    for (const [manifest, lock] of ecosystemPairs) {
      expect(classifyG11DependencyEvidence(tempRepo({ [manifest]: "x\n", [lock]: "y\n" }))).toEqual({
        mode: "trivy-full",
      });
      const foreignLock = lock === "Cargo.lock" ? "package-lock.json" : "Cargo.lock";
      expect(classifyG11DependencyEvidence(tempRepo({ [manifest]: "x\n", [foreignLock]: "y\n" }))).toEqual({
        mode: "unbacked-manifest",
        file: manifest,
      });
    }
    for (const standaloneLock of ["go.mod", "go.sum", "pom.xml"]) {
      expect(classifyG11DependencyEvidence(tempRepo({ [standaloneLock]: "x\n" }))).toEqual({ mode: "trivy-full" });
    }
    for (const manifest of [
      "Cartfile",
      "MODULE.bazel",
      "WORKSPACE",
      "WORKSPACE.bazel",
      "shard.yml",
      "dub.json",
      "dub.sdl",
      "elm.json",
      "gleam.toml",
      "Chart.yaml",
      "Gopkg.toml",
      "glide.yaml",
      "Berksfile",
      "Puppetfile",
      "bower.json",
    ]) {
      expect(classifyG11DependencyEvidence(tempRepo({ [manifest]: "x\n", "package-lock.json": "{}" }))).toEqual({
        mode: "unbacked-manifest",
        file: manifest,
      });
    }
    for (const lock of [
      "Podfile.lock",
      "Manifest.toml",
      "manifest.toml",
      "flake.lock",
      "paket.lock",
      "renv.lock",
      "pdm.lock",
      "pixi.lock",
      "Cartfile.resolved",
      "dub.selections.json",
      ".terraform.lock.hcl",
      "Chart.lock",
      "Gopkg.lock",
      "glide.lock",
      "Berksfile.lock",
      "Puppetfile.lock",
      "spago.lock",
      "shard.lock",
      "nimble.lock",
      "packrat.lock",
      "opam.locked",
      "conda-lock.yml",
      "conda-lock.yaml",
      "MODULE.bazel.lock",
    ]) {
      expect(classifyG11DependencyEvidence(tempRepo({ "package-lock.json": "{}", [lock]: "x\n" }))).toEqual({
        mode: "unsupported-lockfile",
        file: lock,
      });
    }
    expect(
      classifyG11DependencyEvidence(
        tempRepo({ "package-lock.json": "{}", "z/Podfile.lock": "x\n", "a/pdm.lock": "x\n" }),
      ),
    ).toEqual({ mode: "unsupported-lockfile", file: "a/pdm.lock" });
    expect(classifyG11DependencyEvidence(tempRepo({ "z.unknown": "x\n", "a.unknown": "x\n" }))).toEqual({
      mode: "unrecognized-dependency-file",
      file: "a.unknown",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "deno.json": { dir: true } }))).toEqual({
      mode: "deno-fallback",
    });

    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "package.json": JSON.stringify({ workspaces: { packages: ["./packages/*", "!./packages/skip/", ".", 1] } }),
          "yarn.lock": "x\n",
          "packages/ok/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "package.json": JSON.stringify({ workspaces: { packages: ["packages/*", "!packages/skip"] } }),
          "yarn.lock": "x\n",
          "packages/skip/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "packages/skip/package.json" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-workspace.yaml": "packages: ['packages/*', '!packages/skip'] # inline\nother: true\n",
          "pnpm-lock.yaml": "x\n",
          "packages/ok/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-workspace.yaml": "packages:\n  - 'packages/*' # member\n  - '!packages/skip'\ncatalog:\n  - 'bad/*'\n",
          "pnpm-lock.yaml": "x\n",
          "packages/ok/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-workspace.yaml": "packages:\n  - packages/*\ncatalog:\n  - other/*\n",
          "pnpm-lock.yaml": "x\n",
          "other/a/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "other/a/package.json" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "Cargo.toml":
            '[package]\nname = "r"\n[workspace]\nmembers = ["crates/*", \'apps/cli\'] # comment\nexclude = ["crates/skip#1"]\n[dependencies]\n',
          "Cargo.lock": "v\n",
          "crates/ok/Cargo.toml": "[package]\n",
          "apps/cli/Cargo.toml": "[package]\n",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "Cargo.toml": '[workspace]\nmembers = ["crates/*"]\nexclude = ["crates/skip#1"]\n',
          "Cargo.lock": "v\n",
          "crates/skip#1/Cargo.toml": "[package]\n",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "crates/skip#1/Cargo.toml" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pyproject.toml": '[tool.uv.workspace]\nmembers = ["pkgs/*"]\nexclude = ["pkgs/skip"]\n',
          "uv.lock": "v\n",
          "pkgs/a/pyproject.toml": "[project]\n",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pyproject.toml": '[tool.uv.workspace]\nmembers = ["pkgs/*"]\nexclude = ["pkgs/skip"]\n',
          "uv.lock": "v\n",
          "pkgs/skip/pyproject.toml": "[project]\n",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "pkgs/skip/pyproject.toml" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "stack.yaml": "packages:\n  - pkgs/a\n",
          "stack.yaml.lock": "v\n",
          "pkgs/a/a.cabal": "name: a\n",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "cabal.project": "packages: pkgs/a/*.cabal -- comment\n  pkgs/b/\nconstraints: any.aeson == 2.0\n  pkgs/c/\n",
          "cabal.project.freeze": "v\n",
          "pkgs/a/a.cabal": "name: a\n",
          "pkgs/b/b.cabal": "name: b\n",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "cabal.project": "packages: pkgs/a/\nconstraints: x\n  pkgs/c/\n",
          "cabal.project.freeze": "v\n",
          "pkgs/c/c.cabal": "name: c\n",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "pkgs/c/c.cabal" });

    const sdkProject = (inner: string, rootAttr = 'Sdk="Microsoft.NET.Sdk"') =>
      `<Project ${rootAttr}><PropertyGroup><TargetFrameworks>net11.0</TargetFrameworks></PropertyGroup>${inner}</Project>\n`;
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-lock.yaml": "v\n",
          "sub/Tool.csproj": sdkProject('<ItemGroup><Compile Include="A.cs" /></ItemGroup>'),
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({ "sub/Tool.csproj": sdkProject('<ItemGroup><Compile Include="A.cs" /></ItemGroup>') }),
      ),
    ).toEqual({ mode: "unrecognized-dependency-file", file: "sub/Tool.csproj" });
    for (const tag of [
      "PackageReference",
      "GlobalPackageReference",
      "PackageDownload",
      "PackageVersion",
      "DotNetCliToolReference",
      "Import",
      "Sdk",
    ]) {
      expect(
        classifyG11DependencyEvidence(
          tempRepo({
            "pnpm-lock.yaml": "v\n",
            "App.csproj": sdkProject(`<ItemGroup><${tag} Include="X" /></ItemGroup>`),
          }),
        ),
      ).toEqual({ mode: "unbacked-manifest", file: "App.csproj" });
    }
    for (const dirProp of ["Directory.Build.props", "Directory.Build.targets", "sub/Directory.Build.props"]) {
      expect(
        classifyG11DependencyEvidence(
          tempRepo({
            "pnpm-lock.yaml": "v\n",
            [dirProp]: "<Project />\n",
            "sub/Tool.csproj": sdkProject(""),
          }),
        ),
      ).toEqual({ mode: "unbacked-manifest", file: "sub/Tool.csproj" });
    }
    expect(classifyG11DependencyEvidence(tempRepo({ "pnpm-lock.yaml": "v\n", "Bad.csproj": "<Broken" }))).toEqual({
      mode: "unbacked-manifest",
      file: "Bad.csproj",
    });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-lock.yaml": "v\n",
          "NoSdk.csproj":
            "<Project><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "NoSdk.csproj" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({ "pnpm-lock.yaml": "v\n", "real.xml": sdkProject(""), "Sym.csproj": { symlinkTo: "real.xml" } }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "Sym.csproj" });

    for (const base of [
      "LICENSE",
      "LICENCE",
      "NOTICE",
      "COPYING",
      "PATENTS",
      "CODEOWNERS",
      ".gitignore",
      ".gitattributes",
      ".gitkeep",
      ".editorconfig",
      ".npmrc",
    ]) {
      expect(classifyG11DependencyEvidence(tempRepo({ [base]: "ok\n" }))).toEqual({ mode: "absence-only" });
    }
    for (const ext of [
      ".md",
      ".mdx",
      ".markdown",
      ".rst",
      ".adoc",
      ".png",
      ".jpg",
      ".jpeg",
      ".gif",
      ".svg",
      ".webp",
      ".ico",
      ".pdf",
      ".csv",
      ".mmd",
      ".mermaid",
    ]) {
      expect(classifyG11DependencyEvidence(tempRepo({ [`doc${ext}`]: "ok\n" }))).toEqual({ mode: "absence-only" });
    }
    for (const govJson of [
      "superman.config.json",
      "superman.lock.json",
      ".superman/runtime.json",
      ".superman/comment-baselines.json",
      ".superman/vault/vault.json",
      ".archgate/config.json",
      "plugin.json",
      ".claude-plugin/plugin.json",
      ".claude-plugin/marketplace.json",
      ".codex-plugin/plugin.json",
      ".agents/plugins/marketplace.json",
      ".github/plugin/marketplace.json",
      ".claude/settings.json",
      ".superman/ci/tool-assets.json",
      "schema/config.v1.json",
    ]) {
      expect(classifyG11DependencyEvidence(tempRepo({ [govJson]: "{}\n" }))).toEqual({ mode: "absence-only" });
    }
    for (const depKey of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
      "imports",
      "scopes",
      "importMap",
      "workspaces",
      "packages",
      "specifiers",
    ]) {
      expect(
        classifyG11DependencyEvidence(tempRepo({ "superman.config.json": JSON.stringify({ [depKey]: {} }) })),
      ).toEqual({ mode: "unrecognized-dependency-file", file: "superman.config.json" });
    }
    expect(classifyG11DependencyEvidence(tempRepo({ "superman.lock.json": "{ broken" }))).toEqual({
      mode: "unsupported-lockfile",
      file: "superman.lock.json",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ "apm.lock.yaml": "dependencies:\n  - foo\n" }))).toEqual({
      mode: "unsupported-lockfile",
      file: "apm.lock.yaml",
    });
    for (const badApm of [
      "",
      "# only comment\n",
      "name: x\nversion: 1.0.0\ndependencies: []\n",
      "  name: x\nversion: 1.0.0\n",
    ]) {
      expect(classifyG11DependencyEvidence(tempRepo({ "apm.yml": badApm }))).toEqual({
        mode: "unbacked-manifest",
        file: "apm.yml",
      });
    }
    expect(classifyG11DependencyEvidence(tempRepo({ ".superman/deno.json": '{"lock":false}\n' }))).toEqual({
      mode: "absence-only",
    });
    for (const badDeno of [
      '{"lock":true}\n',
      '{"lock":false,"importMap":"a"}\n',
      '{"lock":false,"scopes":{}}\n',
      '{"lock":false,"workspace":[]}\n',
      '{"lock":false,"dependencies":{}}\n',
      '{"lock":false,"imports":"bad"}\n',
      '{"lock":false,"imports":{"a":"npm:a@1.0.0"}}\n',
    ]) {
      expect(classifyG11DependencyEvidence(tempRepo({ ".superman/deno.json": badDeno }))).toEqual({
        mode: "deno-fallback",
      });
    }
    expect(classifyG11DependencyEvidence(tempRepo({ "lefthook.yml": "dependencies:\n  - a\n" }))).toEqual({
      mode: "unrecognized-dependency-file",
      file: "lefthook.yml",
    });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({ ".github/workflows/ci.yml": "name: ci\non: push\nchannels:\n  - conda-forge\njobs: {}\n" }),
      ),
    ).toEqual({ mode: "unrecognized-dependency-file", file: ".github/workflows/ci.yml" });
    expect(classifyG11DependencyEvidence(tempRepo({ ".github/workflows/ci.yml": "name: ci\njobs: {}\n" }))).toEqual({
      mode: "unrecognized-dependency-file",
      file: ".github/workflows/ci.yml",
    });
    expect(classifyG11DependencyEvidence(tempRepo({ ".archgate/adrs/x.rules.ts": 'import "npm:zod";\n' }))).toEqual({
      mode: "unrecognized-dependency-file",
      file: ".archgate/adrs/x.rules.ts",
    });
    expect(
      classifyG11DependencyEvidence(tempRepo({ ".superman/hooks/pre-commit": 'import "https://deno.land/x";\n' })),
    ).toEqual({ mode: "unrecognized-dependency-file", file: ".superman/hooks/pre-commit" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "real.md": "# ok\n", "link.md": { symlinkTo: "real.md" } })),
    ).toEqual({ mode: "unrecognized-dependency-file", file: "link.md" });
    for (const pipLine of [
      "--index-url https://pypi.org/simple\n",
      "hg+https://example.test/r\n",
      "pkg[extra]~=1.2\n",
      "  requests == 2.31.0  \n",
    ]) {
      expect(classifyG11DependencyEvidence(tempRepo({ "list.txt": pipLine }))).toEqual({
        mode: "unrecognized-dependency-file",
        file: "list.txt",
      });
    }

    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "docs/prose.txt":
            "Notes about -r flag and --index-url option.\nMentions git+https URLs in text.\n— x == 1\nmy-cmakelists.txt\n",
          "docs/my-cmakelists.txt": "plain text\n",
          "lefthook.yml": "pre-commit:\n  # no dependencies: here\n  commands: {}\n",
          ".github/workflows/ci.yml": "on :\n  push:\njobs :\n  # no channels: here\n  b:\n    runs-on: x\n",
          "apm.yml": "   \n  # header\nname: docs\nversion :  0.1.0\ndescription:\tDocs\n",
        }),
      ),
    ).toEqual({ mode: "absence-only" });
    for (const [txtName, txtBody] of [
      ["constraints.txt", "plain notes\n"],
      ["constraints-dev.txt", "plain notes\n"],
      ["CONSTRAINTS.TXT", "plain notes\n"],
      ["CMakeLists.txt", "plain notes\n"],
    ] as const) {
      expect(classifyG11DependencyEvidence(tempRepo({ [txtName]: txtBody }))).toEqual({
        mode: "unrecognized-dependency-file",
        file: txtName,
      });
    }

    expect(classifyG11DependencyEvidence(tempRepo({ ".superman/deno.json": "{ broken" }))).toEqual({
      mode: "deno-fallback",
    });
    for (const badApm of ["name:   \n", "bad: 1 #\n", "name_extra: x\n"]) {
      expect(classifyG11DependencyEvidence(tempRepo({ "apm.yml": badApm }))).toEqual({
        mode: "unbacked-manifest",
        file: "apm.yml",
      });
    }
    expect(
      classifyG11DependencyEvidence(tempRepo({ "real.yml": "name: x\n", "apm.yml": { symlinkTo: "real.yml" } })),
    ).toEqual({ mode: "unbacked-manifest", file: "apm.yml" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "real.lock": 'lockfile_version: "1"\ndependencies: []\n',
          "apm.lock.yaml": { symlinkTo: "real.lock" },
        }),
      ),
    ).toEqual({ mode: "unsupported-lockfile", file: "apm.lock.yaml" });
    for (const symGov of ["lefthook.yml", ".github/workflows/ci.yml", ".superman/hooks/pre-commit"]) {
      expect(
        classifyG11DependencyEvidence(
          tempRepo({ "README.md": "on: push\njobs: {}\n", [symGov]: { symlinkTo: "README.md" } }),
        ),
      ).toEqual({ mode: "unrecognized-dependency-file", file: symGov });
    }
    for (const [badGov, body] of [
      ["lefthook.yml", "dependencies : []\n"],
      ["other/.superman/ci/foo.json", "{}\n"],
      ["schema/config.v1.json.bak", "{}\n"],
      ["sub/.github/workflows/ci.yml", "on: push\njobs: {}\n"],
      [".github/workflows/ci.yml.bak", "on: push\njobs: {}\n"],
      [".github/workflows/ci.yml", "note: run on: push\njobs: {}\n"],
      [".github/workflows/ci.yml", "on: push\n# jobs: {}\n"],
      ["sub/.archgate/adrs/x.rules.ts", "export default {};\n"],
      [".archgate/adrs/x.rules.ts.bak", "export default {};\n"],
      [".superman/hooks/pre-commit", 'import "http://example.test/x.ts";\n'],
    ] as const) {
      expect(classifyG11DependencyEvidence(tempRepo({ [badGov]: body }))).toEqual({
        mode: "unrecognized-dependency-file",
        file: badGov,
      });
    }

    const singleTargetSdk =
      '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Project>\n';
    expect(
      classifyG11DependencyEvidence(tempRepo({ "pnpm-lock.yaml": "v\n", "sub/deep/Tool.csproj": singleTargetSdk })),
    ).toEqual({ mode: "trivy-full" });
    for (const propPath of ["Directory.Build.props", "sub/Directory.Build.props", "sub/deep/Directory.Build.props"]) {
      expect(
        classifyG11DependencyEvidence(
          tempRepo({ "pnpm-lock.yaml": "v\n", [propPath]: "<Project />\n", "sub/deep/Tool.csproj": singleTargetSdk }),
        ),
      ).toEqual({ mode: "unbacked-manifest", file: "sub/deep/Tool.csproj" });
    }
    for (const [projName, xml] of [
      ["Empty.csproj", "<!-- comment only -->\n"],
      [
        "WrongRoot.csproj",
        '<Other Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net11.0</TargetFramework></PropertyGroup></Other>',
      ],
      [
        "NoTarget.csproj",
        '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType></PropertyGroup></Project>',
      ],
    ] as const) {
      expect(classifyG11DependencyEvidence(tempRepo({ "pnpm-lock.yaml": "v\n", [projName]: xml }))).toEqual({
        mode: "unbacked-manifest",
        file: projName,
      });
    }

    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "package.json": JSON.stringify({ workspaces: ["  ./packages/ok///  ", "a./b", " !  ./packages/skip/// "] }),
          "package-lock.json": "{}",
          "packages/ok/package.json": "{}",
          "a./b/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "package.json": JSON.stringify({ workspaces: ["packages/*", " !  ./packages/skip/// "] }),
          "package-lock.json": "{}",
          "packages/skip/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "packages/skip/package.json" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "package.json": JSON.stringify({ workspaces: ["crates/*"] }),
          "package-lock.json": "{}",
          "crates/a/Cargo.toml": "[package]\n",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "crates/a/Cargo.toml" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "ab/package.json": JSON.stringify({ workspaces: ["x/*"] }),
          "ab/package-lock.json": "{}",
          "cd/x/pkg/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "cd/x/pkg/package.json" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-workspace.yaml": "  - stray/*\npackages:\n  - packages/a\n\n  - packages/b\n",
          "pnpm-lock.yaml": "v\n",
          "packages/a/package.json": "{}",
          "packages/b/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-workspace.yaml": "  - stray/*\npackages:\n  - packages/a\n",
          "pnpm-lock.yaml": "v\n",
          "stray/a/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "stray/a/package.json" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-workspace.yaml": "packages: [packages/ax\n",
          "pnpm-lock.yaml": "v\n",
          "packages/a/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "packages/a/package.json" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-workspace.yaml": "packages: packages/a]\n",
          "pnpm-lock.yaml": "v\n",
          "packages/a/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "packages/a/package.json" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-workspace.yaml": "packages: invalid\n  - stray/*\n",
          "pnpm-lock.yaml": "v\n",
          "stray/a/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "stray/a/package.json" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-workspace.yaml": "packages: ['packages/*']\n  - stray/*\n",
          "pnpm-lock.yaml": "v\n",
          "stray/a/package.json": "{}",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "stray/a/package.json" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "Cargo.toml":
            'members = ["stray/*"]\n[other]\nmembers = ["other/*"]\n  [ workspace ]  # members = ["bad/*"]\nmembers = [\'apps/c#li\', "crates/a#1"]\n',
          "Cargo.lock": "v\n",
          "apps/c#li/Cargo.toml": "[package]\n",
          "crates/a#1/Cargo.toml": "[package]\n",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    for (const badMember of ["stray/a/Cargo.toml", "other/a/Cargo.toml", "bad/a/Cargo.toml"]) {
      expect(
        classifyG11DependencyEvidence(
          tempRepo({
            "Cargo.toml":
              'members = ["stray/*"]\n[other]\nmembers = ["other/*"]\n  [ workspace ]  # members = ["bad/*"]\nmembers = ["crates/*"]\n',
            "Cargo.lock": "v\n",
            [badMember]: "[package]\n",
          }),
        ),
      ).toEqual({ mode: "unbacked-manifest", file: badMember });
    }
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "cabal.project":
            "  bad/pkg\nother-packages: bad2/pkg\npackages:pkgs/a/*.cabal\n\n  pkgs/*.cabal.dir\npackages  :  pkgs/c\n",
          "cabal.project.freeze": "v\n",
          "pkgs/a/a.cabal": "name: a\n",
          "pkgs/x.cabal.dir/b.cabal": "name: b\n",
          "pkgs/c/c.cabal": "name: c\n",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    for (const badCabal of ["bad/pkg/a.cabal", "bad2/pkg/a.cabal"]) {
      expect(
        classifyG11DependencyEvidence(
          tempRepo({
            "cabal.project": "  bad/pkg\nother-packages: bad2/pkg\npackages  :  pkgs/a\n",
            "cabal.project.freeze": "v\n",
            [badCabal]: "name: a\n",
          }),
        ),
      ).toEqual({ mode: "unbacked-manifest", file: badCabal });
    }
    expect(
      classifyG11DependencyEvidence(tempRepo({ "stack.yaml.lock": "v\n", "cabal.project": "packages: .\n" })),
    ).toEqual({ mode: "unbacked-manifest", file: "cabal.project" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "stack.yaml.lock": "v\n", "pkgs/a/a.cabal": "name: a\n" })),
    ).toEqual({ mode: "unbacked-manifest", file: "pkgs/a/a.cabal" });
    expect(
      classifyG11DependencyEvidence(tempRepo({ "cabal.project.freeze": "v\n", "pkgs/a/a.cabal": "name: a\n" })),
    ).toEqual({ mode: "unbacked-manifest", file: "pkgs/a/a.cabal" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "composer.lock": "{}",
          "cabal.project": "packages: pkgs/*\n",
          "cabal.project.freeze": "v\n",
          "pkgs/a/composer.json": "{}",
        }),
      ),
    ).toEqual({ mode: "unbacked-manifest", file: "pkgs/a/composer.json" });

    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.json": JSON.stringify({ imports: { zod: "npm:zod/v4" } }),
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod": "3.24.2" },
            npm: { "zod@3.24.2": {} },
          }),
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm: npm:zod@^3.24.0": "3.24.2" },
            npm: { "zod@3.24.2": {} },
          }),
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.lock contains invalid npm specifier npm: npm:zod@^3.24.0" });
    for (const badPkgKey of ["justname", "bad/zod@1.0.0", "zod@1.0.0 bad"]) {
      expect(
        preflightDenoAudit(
          tempRepo({
            "deno.lock": JSON.stringify({
              version: "5",
              specifiers: { "npm:zod@^1.0.0": "1.0.0" },
              npm: { [badPkgKey]: {}, "zod@1.0.0": {} },
            }),
          }),
        ),
      ).toEqual({ ok: false, reason: `G11: deno.lock contains invalid npm package entry ${badPkgKey}` });
    }
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": JSON.stringify({
            version: "5",
            specifiers: { "npm:zod@^3.24.0": "3.24.2", "npm:bad@": "1.0.0" },
            npm: { "zod@3.24.2": {} },
          }),
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.lock contains invalid npm specifier npm:bad@" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({ "real.lock": "{}\n", "superman.lock.json": { symlinkTo: "real.lock" } }),
      ),
    ).toEqual({ mode: "unsupported-lockfile", file: "superman.lock.json" });
    for (const [req, okVer, badVer] of [
      [">=1.2.0   <2.0.0", "1.5.0", "2.0.0"],
      ["1.0.0  -  2.0.0", "1.5.0", "2.0.1"],
      ["^1.2.3-alpha", "1.2.3-alpha", "1.2.3-1"],
      ["^1.2.3--a", "1.2.3--a", "1.2.3-1"],
      [">=1.2.3-0 <=1.2.3-1", "1.2.3-1", "1.2.3-alpha"],
      [">=1.2.3-0", "1.2.3--1", "1.2.2"],
      [">=1.2.3-2", "1.2.3-10", "1.2.3-1"],
      [">=1.2.3-10", "1.2.3-10", "1.2.3-2"],
      [">=1.2.3-20", "1.2.3-20", "1.2.3-10"],
      [">=1.2.3-0 <=1.2.3-10", "1.2.3-10", "1.2.3-20"],
      [">=1.2.3-0 <=1.2.3-9a", "1.2.3-10", "1.2.3-9z"],
      [">=1.2.3-0 <=1.2.3-a1", "1.2.3-2", "1.2.3-z"],
      [">=1.2.3-9a", "1.2.3-9z", "1.2.3-10"],
      [">=1.2.3-a1", "1.2.3-z", "1.2.3-2"],
      [">=1.2.3-alpha.1", "1.2.3-alpha.1", "1.2.3-alpha"],
      ["<=1.2.3-alpha", "1.2.3-alpha", "1.2.3-alpha.1"],
      ["<=1.2.3-alpha", "1.2.3-alpha", "1.2.3-alpha.beta"],
      [">=1.2.3-alpha.beta", "1.2.3-alpha.beta", "1.2.3-alpha"],
      [">=1.2.3-alpha.1.2", "1.2.3-alpha.1.3", "1.2.3-alpha.1.1"],
      [">=1.2.3-alpha.1", "1.2.3", "2.2.3-alpha.1"],
      [">=1.2.3-alpha.1", "1.2.3", "1.3.3-alpha.1"],
    ] as const) {
      expect(
        preflightDenoAudit(
          tempRepo({
            "deno.lock": JSON.stringify({
              version: "5",
              specifiers: { [`npm:zod@${req}`]: okVer },
              npm: { [`zod@${okVer}`]: {} },
            }),
          }),
        ),
      ).toEqual({ ok: true, auditedPackages: 1 });
      expect(
        preflightDenoAudit(
          tempRepo({
            "deno.lock": JSON.stringify({
              version: "5",
              specifiers: { [`npm:zod@${req}`]: badVer },
              npm: { [`zod@${badVer}`]: {} },
            }),
          }),
        ).ok,
      ).toBe(false);
    }
    for (const badRange of ["~abc1.2", "~1.2abc", "foo>=1.0.0"]) {
      expect(
        preflightDenoAudit(
          tempRepo({
            "deno.lock": JSON.stringify({
              version: "5",
              specifiers: { [`npm:zod@${badRange}`]: "1.2.0" },
              npm: { "zod@1.2.0": {} },
            }),
          }),
        ).ok,
      ).toBe(false);
    }
  });

  test("resolves G11 Deno pins across bootstrap, tool-assets.json, and superman.lock.json fail-closed", () => {
    expect(resolveG11DenoPin(tempRepo({}), undefined)).toEqual({
      ok: false,
      reason: "G11: deno fallback audit requires a pinned deno version",
    });
    expect(resolveG11DenoPin(tempRepo({}), "  ")).toEqual({
      ok: false,
      reason: "G11: bootstrap tools.deno pin must be a non-empty string",
    });
    expect(resolveG11DenoPin(tempRepo({}), 123)).toEqual({
      ok: false,
      reason: "G11: bootstrap tools.deno pin must be a non-empty string",
    });
    expect(
      resolveG11DenoPin(tempRepo({ "superman.lock.json": JSON.stringify({ tools: { deno: "2.9.9" } }) }), undefined),
    ).toEqual({ ok: true, pin: "2.9.9" });
    expect(
      resolveG11DenoPin(
        tempRepo({
          ".superman/ci/tool-assets.json": JSON.stringify({ deno: { version: "2.9.9" } }),
          "superman.lock.json": JSON.stringify({ tools: { deno: "2.9.9" } }),
        }),
        "2.9.9",
      ),
    ).toEqual({ ok: true, pin: "2.9.9" });
    expect(
      resolveG11DenoPin(
        tempRepo({
          ".superman/ci/tool-assets.json": JSON.stringify({ deno: { version: "2.9.8" } }),
          "superman.lock.json": JSON.stringify({ tools: { deno: "2.9.9" } }),
        }),
        undefined,
      ),
    ).toEqual({
      ok: false,
      reason: "G11: conflicting deno pins across bootstrap, tool-assets.json, and superman.lock.json",
    });
    expect(
      resolveG11DenoPin(tempRepo({ "superman.lock.json": JSON.stringify({ tools: { trivy: "0.77.0" } }) }), undefined),
    ).toEqual({ ok: false, reason: "G11: deno fallback audit requires a pinned deno version" });
    expect(resolveG11DenoPin(tempRepo({ "superman.lock.json": "{}" }), undefined)).toEqual({
      ok: false,
      reason: "G11: deno fallback audit requires a pinned deno version",
    });
    const pendingRes = resolveG11DenoPin(tempRepo({ "superman.lock.json.tmp": "{}" }), "2.9.9");
    expect(pendingRes.ok).toBe(false);
    expect((pendingRes as { ok: false; reason: string }).reason).toContain(
      "superman.lock.json.tmp is pending from an interrupted init",
    );
  });

  test("rejects irregular, malformed, and non-object G11 Deno pin files and manifest/lock sections", () => {
    for (const rel of [".superman/ci/tool-assets.json", "superman.lock.json"] as const) {
      expect(resolveG11DenoPin(tempRepo({ "real.json": "{}", [rel]: { symlinkTo: "real.json" } }), "2.9.9")).toEqual({
        ok: false,
        reason: `G11: ${rel} must be a regular file`,
      });
      expect(resolveG11DenoPin(tempRepo({ [rel]: { dir: true } }), "2.9.9")).toEqual({
        ok: false,
        reason: `G11: ${rel} must be a regular file`,
      });
      expect(resolveG11DenoPin(tempRepo({ [rel]: "{ bad" }), "2.9.9")).toEqual({
        ok: false,
        reason: `G11: ${rel} is not valid JSON`,
      });
      expect(resolveG11DenoPin(tempRepo({ [rel]: "[]" }), "2.9.9")).toEqual({
        ok: false,
        reason: `G11: ${rel} must be a JSON object`,
      });
    }
    expect(resolveG11DenoPin(tempRepo({ ".superman/ci/tool-assets.json": '{"deno":"bad"}' }), undefined)).toEqual({
      ok: false,
      reason: "G11: .superman/ci/tool-assets.json deno must be a JSON object",
    });
    expect(
      resolveG11DenoPin(tempRepo({ ".superman/ci/tool-assets.json": '{"deno":{"version":""}}' }), undefined),
    ).toEqual({
      ok: false,
      reason: "G11: .superman/ci/tool-assets.json deno.version must be a non-empty string",
    });
    expect(resolveG11DenoPin(tempRepo({ "superman.lock.json": '{"tools":"bad"}' }), undefined)).toEqual({
      ok: false,
      reason: "G11: superman.lock.json tools must be a JSON object",
    });
    expect(resolveG11DenoPin(tempRepo({ "superman.lock.json": '{"tools":{"deno":""}}' }), undefined)).toEqual({
      ok: false,
      reason: "G11: superman.lock.json tools.deno must be a non-empty string",
    });
    const baseLock = { version: "5", specifiers: { "npm:zod@^3.24.0": "3.24.2" }, npm: { "zod@3.24.2": {} } };
    expect(preflightDenoAudit(tempRepo({ "deno.lock": JSON.stringify({ ...baseLock, packages: "bad" }) }))).toEqual({
      ok: false,
      reason: "G11: deno.lock packages section must be an object",
    });
    expect(
      preflightDenoAudit(tempRepo({ "deno.lock": JSON.stringify(baseLock), "deno.json": '{"imports":[]}' })),
    ).toEqual({ ok: false, reason: "G11: deno.json imports section must be a JSON object" });
    expect(
      preflightDenoAudit(tempRepo({ "deno.lock": JSON.stringify(baseLock), "deno.json": '{"scopes":[]}' })),
    ).toEqual({ ok: false, reason: "G11: deno.json scopes section must be a JSON object" });
    expect(
      preflightDenoAudit(tempRepo({ "deno.lock": JSON.stringify(baseLock), "deno.json": '{"scopes":{"a":"bad"}}' })),
    ).toEqual({ ok: false, reason: "G11: deno.json scopes entries must be JSON objects" });
  });

  test("allows zero-dependency configs and internal JS/TS sources under absence-only while rejecting external imports", () => {
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "biome.json": '{"linter":{"enabled":true}}\n',
          "biome.jsonc": '// comment\n{"formatter":{"enabled":true}}\n',
          ".jscpd.json": '{"minTokens":50}\n',
          "tsconfig.json": '/* ts */\n{"compilerOptions":{"strict":true}}\n',
          "src/math.ts": 'const tag = "#!";\nexport const add = (a: number, b: number) => a + b + tag.length;\n',
          "src/cast.ts": "export const cast = <number>1;\n",
          "src/View.tsx": "export const View = () => <p>Don't</p>;\n",
          "src/Card.jsx": "export const Card = () => <span>It's ok</span>;\n",
          "test/math.test.ts":
            'import assert from "node:assert";\nimport { add } from "../src/math.ts";\nimport "./helper.mjs";\nassert.equal(add(1, 2), 5);\n',
          "test/helper.mjs": "#!/usr/bin/env -S node --require\nexport const ok = true;\n",
          "scripts/check.js": "#!/usr/bin/env -S node --require",
        }),
      ),
    ).toEqual({ mode: "absence-only" });
    for (const [badRel, badContent] of [
      ["superman.config.json", '// comment\n{"version":1}\n'],
      ["biome.jsonc", "{ broken"],
      ["tsconfig.json", '{"dependencies":{"a":"1.0.0"}}'],
      ["root.ts", "export const x = 1;\n"],
      ["src/ext.ts", 'import "./math.ts";\nimport "zod";\n'],
      [
        "src/bypass.tsx",
        'export const A = () => <div>/*</div>;\nimport "https://example.test/mod.ts";\nexport const B = () => <div>*/</div>;\n',
      ],
      ["src/end.ts", 'import "zod";\nconst tail = "#!";'],
      ["scripts/shebang.mjs", '#!/usr/bin/env node\nimport "zod";\n'],
      ["tests/ext.test.ts", 'import { x } from "npm:zod";\n'],
      ["scripts/dyn.mjs", "const m = await import(pkgName);\n"],
      ["src/broken.ts", 'const s = "unclosed;\n'],
      [".archgate/adrs/bad.rules.ts", 'import "archgate";\n'],
    ] as const) {
      expect(classifyG11DependencyEvidence(tempRepo({ [badRel]: badContent }))).toEqual({
        mode: "unrecognized-dependency-file",
        file: badRel,
      });
    }
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
          "src/dynamicLoader.ts": "export const load = (p: string) => import(p);\n",
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    expect(
      classifyG11DependencyEvidence(
        tempRepo({
          "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
          "deno.json": '{"compilerOptions":{"strict":true}}\n',
          "deno.jsonc": '// comment\n{"fmt":{}}\n',
          "deno.lock": '{"version":"5"}\n',
          "README.md": "# Title with `unclosed backtick\n",
          "src/clean.ts": 'import "./local.ts";\nimport "vitest";\nexport const x = 1;\n',
        }),
      ),
    ).toEqual({ mode: "trivy-full" });
    const mixedActiveCases: Array<Parameters<typeof tempRepo>[0]> = [
      { "pnpm-lock.yaml": "v\n", "deno.json": "{}\n", "deno.lock": '{"npm":{}}\n' },
      { "pnpm-lock.yaml": "v\n", "import_map.json": "{}\n" },
      { "pnpm-lock.yaml": "v\n", "import-map.json": "{}\n" },
      { "pnpm-lock.yaml": "v\n", "deno.json": "// comment\n{}\n" },
      { "pnpm-lock.yaml": "v\n", "deno.json": { symlinkTo: "pnpm-lock.yaml" } },
      { "pnpm-lock.yaml": "v\n", "deno.jsonc": { symlinkTo: "pnpm-lock.yaml" } },
      { "pnpm-lock.yaml": "v\n", ".superman/deno.json": "{}\n" },
      { "pnpm-lock.yaml": "v\n", "deno.json": '{"lock":false}\n' },
      { "pnpm-lock.yaml": "v\n", "deno.json": '{"links":["../pkg"]}\n' },
      { "pnpm-lock.yaml": "v\n", "deno.json": '{"patch":["../pkg"]}\n' },
      { "pnpm-lock.yaml": "v\n", "deno.json": '{"vendor":true}\n' },
      {
        "pnpm-lock.yaml": "v\n",
        "deno.json": "{}\n",
        "src/clean.ts": "export const a = 1;\n",
        "src/mod.ts": 'import "./clean.ts";\nimport "NPM:zod@^3.24.0";\n',
      },
      { "pnpm-lock.yaml": "v\n", "deno.json": "{}\n", "src/mod.ts": 'import "jsr:@std/path@^1.0.0";\n' },
      { "pnpm-lock.yaml": "v\n", "deno.json": "{}\n", "src/mod.ts": 'import "http://example.test/mod.ts";\n' },
      { "pnpm-lock.yaml": "v\n", "deno.json": "{}\n", "src/mod.ts": 'import "https://example.test/mod.ts";\n' },
      {
        "pnpm-lock.yaml": "v\n",
        "deno.json": "{}\n",
        "src/mod.ts": 'import "data:text/javascript,export default 1";\n',
      },
      { "pnpm-lock.yaml": "v\n", "deno.json": "{}\n", "src/mod.ts": 'import "blob:https://example.test/id";\n' },
      { "pnpm-lock.yaml": "v\n", "deno.json": "{}\n", "src/dyn.ts": "await import(pkgName);\n" },
      { "pnpm-lock.yaml": "v\n", "deno.json": "{}\n", "src/link.ts": { symlinkTo: "../pnpm-lock.yaml" } },
    ];
    for (const mixedActive of mixedActiveCases) {
      expect(classifyG11DependencyEvidence(tempRepo(mixedActive))).toEqual({ mode: "trivy-and-deno" });
    }
  });

  test("preflight enforces root deno.lock manifest lock settings and validates inline Deno scheme specifiers in JS/TS sources", () => {
    for (const allowedLock of [
      true,
      "deno.lock",
      "./deno.lock",
      { path: "deno.lock" },
      { path: "./deno.lock", frozen: true },
      { frozen: false },
    ]) {
      expect(
        preflightDenoAudit(
          tempRepo({
            "deno.lock": LOCK_NPM,
            "deno.json": JSON.stringify({ lock: allowedLock, imports: { zod: "npm:zod@^3.24.0" } }),
          }),
        ),
      ).toEqual({ ok: true, auditedPackages: 1 });
    }
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": LOCK_NPM,
          "deno.json": JSON.stringify({ lock: false, imports: { zod: "npm:zod@^3.24.0" } }),
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: deno.json disables deno.lock" });
    for (const [rel, badLock] of [
      ["deno.json", "other.lock"],
      ["deno.json", 123],
      ["deno.json", ["ts"]],
      ["deno.json", { path: "other.lock" }],
      ["deno.json", { path: 123 }],
      ["deno.json", { path: "deno.lock", extra: 1 }],
      ["deno.json", { frozen: "yes" }],
      ["sub/deno.json", "deno.lock"],
      ["sub/deno.json", "./deno.lock"],
      ["sub/deno.json", { path: "deno.lock" }],
    ] as const) {
      expect(
        preflightDenoAudit(
          tempRepo({
            "deno.lock": LOCK_NPM,
            [rel]: JSON.stringify({ lock: badLock, imports: { zod: "npm:zod@^3.24.0" } }),
          }),
        ),
      ).toEqual({
        ok: false,
        reason: `G11: ${rel} custom lock configuration cannot be audited by deno audit`,
      });
    }
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": LOCK_NPM,
          "deno.json": "{}\n",
          "src/mod.ts": 'import "./helper.ts";\nimport "npm:zod@^3.24.0";\n',
        }),
      ),
    ).toEqual({ ok: true, auditedPackages: 1 });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": LOCK_NPM,
          "src/link.ts": { symlinkTo: "../deno.lock" },
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: src/link.ts must be a regular file" });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": LOCK_NPM,
          "src/dyn.ts": "await import(pkgName);\n",
        }),
      ),
    ).toEqual({ ok: false, reason: "G11: src/dyn.ts contains unresolvable or dynamic import" });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": LOCK_NPM,
          "src/bad.ts": 'import "jsr:@std/path@^1.0.0";\n',
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: src/bad.ts contains unsupported non-npm dependency jsr:@std/path@^1.0.0",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": LOCK_NPM,
          "src/bad.ts": 'import "npm:bad@";\n',
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: src/bad.ts contains invalid npm dependency npm:bad@",
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": LOCK_NPM,
          "src/bad.ts": 'import "npm:chalk@^5.0.0";\n',
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock is out of date with src/bad.ts (missing specifier npm:chalk@^5.0.0)",
    });
    const twoPkgLock = JSON.stringify({
      version: "5",
      specifiers: { "npm:zod@^3.24.0": "3.24.2", "npm:chalk@^5.0.0": "5.3.0" },
      npm: { "zod@3.24.2": {}, "chalk@5.3.0": {} },
    });
    expect(
      preflightDenoAudit(
        tempRepo({
          "deno.lock": twoPkgLock,
          "src/onlyZod.ts": 'import "npm:zod@^3.24.0";\n',
        }),
      ),
    ).toEqual({
      ok: false,
      reason: "G11: deno.lock is out of date (stale specifier npm:chalk@^5.0.0 not declared in deno manifests)",
    });
  });
});
