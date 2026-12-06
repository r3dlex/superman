// Process suite for `.superman/deno-bootstrap/pr-policy.ts`.
//
// Drives the Deno PR policy evaluator directly over isolated temporary Git
// repositories, forwarding `DENO_COVERAGE_DIR` and `DENO_DIR` so every policy
// branch (effective policy closure, JSONC, executable configs, ratchet, package
// fields, configured JSON pointers, brought/knowledge/spec/chore kinds, and
// tree-identity guards) is verified under real Deno execution.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type TestContext, test } from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureEnvironment, runOwned } from "../../ci/raw-fixture.ts";
import { DENO_LAUNCH_FLAGS, DENO_PERMISSIONS } from "../exec.ts";

const repository = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."));
const policyPath = realpathSync(join(repository, ".superman/deno-bootstrap/pr-policy.ts"));
const isolated = fixtureEnvironment();

function explicitDeno(): string {
  const binary = process.env.SUPERMAN_DENO_BIN;
  if (!binary) throw new Error("explicit Deno path is required");
  if (binary === process.execPath) throw new Error("Node is not a Deno launch fallback");
  return binary;
}

function policyFixture(t: TestContext, branch: string, kind = "behavior") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "superman-deno-pr-policy-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args: string[]) => {
    const res = runOwned("git", ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], {
      cwd: root,
      env: isolated,
      encoding: "utf8",
      shell: false,
      timeout: 30_000,
    });
    assert.equal(res.status, 0, res.stderr);
    return res.stdout;
  };
  const write = (file: string, text: string) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  git("init", "--quiet", "--initial-branch=main");
  git("config", "user.name", "Deno Policy Fixture");
  git("config", "user.email", "fixture@example.invalid");
  write(".scratch/demo/spec.md", "# Approved spec\n");
  write(".scratch/demo/issues/01-task.md", `# Ticket\n\n**Status:** ready-for-agent\n\n**Kind:** ${kind}\n`);
  write(".superman/vault/vault.json", "{}\n");
  write(".superman/vault/raw/source.md", "Reviewed source\n");
  write("wiki/index.md", "# Index\n");
  write("wiki/log.md", "# Log\n");
  write("package.json", JSON.stringify({ name: "fixture", devDependencies: { lefthook: "2.2.2" } }));
  git("add", "--all");
  git("commit", "--quiet", "-m", "approved base");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("switch", "--quiet", "-c", branch);
  return {
    root,
    write,
    git,
    check(commit = true, extraEnv: Record<string, string | undefined> = {}) {
      if (commit) {
        git("add", "--all");
        git("commit", "--quiet", "--allow-empty", "-m", "candidate");
      }
      const res = runOwned(explicitDeno(), ["run", ...DENO_LAUNCH_FLAGS, ...DENO_PERMISSIONS, policyPath], {
        cwd: root,
        env: {
          ...isolated,
          HEAD_REF: branch,
          BASE_REF: "main",
          ...(process.env.DENO_COVERAGE_DIR ? { DENO_COVERAGE_DIR: process.env.DENO_COVERAGE_DIR } : {}),
          ...(process.env.DENO_DIR ? { DENO_DIR: process.env.DENO_DIR } : {}),
          ...extraEnv,
        },
        encoding: "utf8",
        shell: false,
        timeout: 30_000,
      });
      assert.ifError(res.error);
      return { status: res.status, output: `${res.stdout}${res.stderr}` };
    },
  };
}

test("Deno pr-policy classifies main, spec lanes, chore/skills, chore/wiki, knowledge tickets, Status-only edits, and unknown branches", (t) => {
  // main (nightly)
  const nightly = policyFixture(t, "ticket/demo-01");
  const rMain = nightly.check(true, { HEAD_REF: "main" });
  assert.equal(rMain.status, 0, rMain.output);
  assert.match(rMain.output, /kind: main \(nightly\)/u);

  // bad SHA rejected
  const rBadSha = nightly.check(false, { HEAD_SHA: "not-a-sha" });
  assert.equal(rBadSha.status, 1, rBadSha.output);
  assert.match(rBadSha.output, /Event revisions must be full commit SHAs/u);

  // spec lane allowed & disallowed paths
  const specLane = policyFixture(t, "spec/demo-lane");
  specLane.write(".scratch/demo/notes.md", "ok\n");
  assert.equal(specLane.check().status, 0);
  specLane.write("src/forbidden.ts", "export const x = 1;\n");
  const rSpecSrc = specLane.check();
  assert.equal(rSpecSrc.status, 1, rSpecSrc.output);
  assert.match(rSpecSrc.output, /spec-kind PRs may not change this path/u);

  // legacy double-hyphen spec lane & unknown spec
  const legacySpec = policyFixture(t, "spec/demo--legacy");
  legacySpec.write(".scratch/demo/notes.md", "ok\n");
  assert.equal(legacySpec.check().status, 0);

  // chore/skills allowed and refused
  const skills = policyFixture(t, "chore/skills-sync");
  skills.write("wiki/log.md", "# Log\nUpdated\n");
  assert.equal(skills.check().status, 0);
  skills.write("src/code.ts", "export const x = 1;\n");
  const rSkills = skills.check();
  assert.equal(rSkills.status, 1, rSkills.output);
  assert.match(rSkills.output, /chore\/skills-\* PRs may only change/u);

  // chore/wiki allowed and refused
  const wiki = policyFixture(t, "chore/wiki-refresh");
  wiki.write("wiki/note.md", "# Note\n");
  assert.equal(wiki.check().status, 0);
  wiki.write("src/code.ts", "export const x = 1;\n");
  const rWiki = wiki.check();
  assert.equal(rWiki.status, 1, rWiki.output);
  assert.match(rWiki.output, /G4: chore\/wiki-\* PRs may only change/u);

  // knowledge ticket: wiki + Status-only allowed, code refused
  const know = policyFixture(t, "ticket/demo-01", "knowledge");
  know.write("wiki/note.md", "# Knowledge\n");
  know.write(".scratch/demo/issues/01-task.md", "# Ticket\n\n**Status:** resolved\n\n**Kind:** knowledge\n");
  assert.equal(know.check().status, 0);
  know.write("src/code.ts", "export const x = 1;\n");
  const rKnow = know.check();
  assert.equal(rKnow.status, 1, rKnow.output);
  assert.match(rKnow.output, /G4: knowledge tickets may only change/u);

  // behavior ticket: own Status-only allowed, body edit refused
  const statusEdit = policyFixture(t, "ticket/demo-01");
  statusEdit.write(".scratch/demo/issues/01-task.md", "# Ticket\n\n**Status:** resolved\n\n**Kind:** behavior\n");
  assert.equal(statusEdit.check().status, 0);
  statusEdit.write(".scratch/demo/issues/01-task.md", "# Edited title\n\n**Status:** resolved\n\n**Kind:** behavior\n");
  const rBody = statusEdit.check();
  assert.equal(rBody.status, 1, rBody.output);
  assert.match(rBody.output, /G4: ticket PRs may only edit the Status line/u);

  // unknown branch
  const unknown = policyFixture(t, "feature/unrecognized");
  const rUnknown = unknown.check();
  assert.equal(rUnknown.status, 1, rUnknown.output);
  assert.match(rUnknown.output, /Unknown PR kind/u);
});

test("Deno pr-policy enforces G8 ticket traceability, brought tickets, and tree identity guards", (t) => {
  // Missing spec on base
  const noSpec = policyFixture(t, "ticket/missing-01");
  const rNoSpec = noSpec.check();
  assert.equal(rNoSpec.status, 1, rNoSpec.output);
  assert.match(rNoSpec.output, /G8: \.scratch\/missing\/spec\.md does not exist/u);

  // Same number with different padding (001 vs 01)
  const padded = policyFixture(t, "ticket/demo-001");
  padded.write(".scratch/demo/issues/001-dup.md", "# Dup\n**Kind:** behavior\n");
  const rPadded = padded.check();
  assert.equal(rPadded.status, 1, rPadded.output);
  assert.match(rPadded.output, /holds ticket 1 as/u);

  // Brought ticket: valid behavior, invalid Kind (knowledge), symlink mode, and duplicate
  const broughtOk = policyFixture(t, "ticket/demo-02");
  broughtOk.write(".scratch/demo/issues/02-fix.md", "# Fix\n**Kind:** behavior\n");
  assert.equal(broughtOk.check().status, 0);

  const broughtKnowledge = policyFixture(t, "ticket/demo-02");
  broughtKnowledge.write(".scratch/demo/issues/02-fix.md", "# Fix\n**Kind:** knowledge\n");
  const rBroughtK = broughtKnowledge.check();
  assert.equal(rBroughtK.status, 1, rBroughtK.output);
  assert.match(rBroughtK.output, /G8: a brought ticket declares exactly one Kind/u);

  const broughtLink = policyFixture(t, "ticket/demo-02");
  broughtLink.write("target.md", "# Target\n**Kind:** behavior\n");
  symlinkSync("../../../target.md", join(broughtLink.root, ".scratch/demo/issues/02-fix.md"));
  const rBroughtL = broughtLink.check();
  assert.equal(rBroughtL.status, 1, rBroughtL.output);
  assert.match(rBroughtL.output, /G8: a brought ticket is a regular, non-executable file/u);

  const broughtTwo = policyFixture(t, "ticket/demo-02");
  broughtTwo.write(".scratch/demo/issues/02-a.md", "# A\n**Kind:** behavior\n");
  broughtTwo.write(".scratch/demo/issues/02-b.md", "# B\n**Kind:** behavior\n");
  const rBroughtTwo = broughtTwo.check();
  assert.equal(rBroughtTwo.status, 1, rBroughtTwo.output);
  assert.match(rBroughtTwo.output, /the head has 2/u);

  // Invalid Kind on approved-base ticket
  const badKind = policyFixture(t, "ticket/demo-01", "bogus");
  const rBadKind = badKind.check();
  assert.equal(rBadKind.status, 1, rBadKind.output);
  assert.match(rBadKind.output, /Kind must be behavior, refactor or knowledge/u);

  // Tree identity guards: symlink under wiki, case alias of protected path, case collision
  const wikiLink = policyFixture(t, "chore/wiki-link");
  symlinkSync("../.superman/vault/vault.json", join(wikiLink.root, "wiki/redirect.md"));
  const rWikiLink = wikiLink.check();
  assert.equal(rWikiLink.status, 1, rWikiLink.output);
  assert.match(rWikiLink.output, /Knowledge paths must be regular files/u);

  const caseAlias = policyFixture(t, "ticket/demo-01");
  caseAlias.write("BIOME.json", "{}\n");
  const rAlias = caseAlias.check();
  assert.equal(rAlias.status, 1, rAlias.output);
  assert.match(rAlias.output, /G4: Case\/Unicode alias of a protected policy path/u);

  // Two distinct paths in Git tree that fold to the same NFC lowercase identity
  const collision = policyFixture(t, "ticket/demo-01");
  const blob = collision.git("hash-object", "-w", "--stdin").trim();
  const emptyBlob = blob || collision.git("rev-parse", "HEAD:wiki/index.md").trim();
  collision.git(
    "update-index",
    "--add",
    "--cacheinfo",
    `100644,${emptyBlob},README.md`,
    "--cacheinfo",
    `100644,${emptyBlob},readme.md`,
  );
  collision.git("commit", "--quiet", "-m", "case collision");
  const rCol = collision.check(false);
  assert.equal(rCol.status, 1, rCol.output);
  assert.match(rCol.output, /G4: Case\/Unicode path collision/u);
});

test("Deno pr-policy enforces ratchet monotonicity, package.json policy, and superman.config.json protected fields", (t) => {
  // Ratchet: creating on ticket refused
  const createRatchet = policyFixture(t, "ticket/demo-01");
  createRatchet.write("superman.ratchet.json", JSON.stringify({ mutationScore: 90, jscpdPct: 0 }));
  const rCreate = createRatchet.check();
  assert.equal(rCreate.status, 1, rCreate.output);
  assert.match(rCreate.output, /Creating or deleting the ratchet file needs a spec-kind PR/u);

  // Ratchet on base: tighten passes; loosen / add key / unknown key / invalid JSON refused
  const ratchetRepo = policyFixture(t, "ticket/demo-01");
  ratchetRepo.git("switch", "--quiet", "main");
  ratchetRepo.write(
    "superman.ratchet.json",
    JSON.stringify({ mutationScore: 90, jscpdPct: 2, customMetric: 1, qualityInputsHash: "abc" }),
  );
  ratchetRepo.git("add", "--all");
  ratchetRepo.git("commit", "--quiet", "-m", "base ratchet");
  ratchetRepo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  ratchetRepo.git("switch", "--quiet", "-C", "ticket/demo-01");

  // Tightening passes
  ratchetRepo.write(
    "superman.ratchet.json",
    JSON.stringify({ mutationScore: 92, jscpdPct: 1, customMetric: 1, qualityInputsHash: "abc" }),
  );
  assert.equal(ratchetRepo.check().status, 0);

  // Lowering mutationScore, raising jscpdPct, changing unknown numeric key, changing non-numeric key
  ratchetRepo.write(
    "superman.ratchet.json",
    JSON.stringify({ mutationScore: 80, jscpdPct: 3, customMetric: 2, qualityInputsHash: "def" }),
  );
  const rBadRatchet = ratchetRepo.check();
  assert.equal(rBadRatchet.status, 1, rBadRatchet.output);
  assert.match(rBadRatchet.output, /mutationScore lowered/u);
  assert.match(rBadRatchet.output, /jscpdPct raised/u);
  assert.match(rBadRatchet.output, /Unknown ratchet key "customMetric"/u);
  assert.match(rBadRatchet.output, /Ratchet key "qualityInputsHash" added, removed or not numeric/u);

  // Invalid ratchet JSON
  ratchetRepo.write("superman.ratchet.json", "{broken");
  const rJson = ratchetRepo.check();
  assert.equal(rJson.status, 1, rJson.output);
  assert.match(rJson.output, /Ratchet file is not valid JSON/u);

  // Package policy: neutral description edit passes; lefthook & gate dep & invalid JSON & symlink refused
  const pkgRepo = policyFixture(t, "ticket/demo-01");
  pkgRepo.write(
    "package.json",
    JSON.stringify({ name: "fixture", description: "ok", devDependencies: { lefthook: "2.2.2" } }),
  );
  assert.equal(pkgRepo.check().status, 0);
  pkgRepo.write(
    "package.json",
    JSON.stringify({ name: "fixture", devDependencies: { lefthook: "2.2.3", vitest: "5.0.5" } }),
  );
  const rPkg = pkgRepo.check();
  assert.equal(rPkg.status, 1, rPkg.output);
  assert.match(rPkg.output, /Lefthook pin or lifecycle policy/u);
  assert.match(rPkg.output, /Protected package field/u);

  pkgRepo.write("package.json", "{invalid");
  const rPkgBad = pkgRepo.check();
  assert.equal(rPkgBad.status, 1, rPkgBad.output);
  assert.match(rPkgBad.output, /invalid package JSON/u);

  const pkgLink = policyFixture(t, "ticket/demo-01");
  pkgLink.write("real-pkg.json", "{}");
  rmSync(join(pkgLink.root, "package.json"));
  symlinkSync("real-pkg.json", join(pkgLink.root, "package.json"));
  const rPkgLink = pkgLink.check();
  assert.equal(rPkgLink.status, 1, rPkgLink.output);
  assert.match(rPkgLink.output, /Package policy must be a regular file/u);

  // superman.config.json: paths.protected + paths.protectedFields (RFC 6901 ~0/~1 + empty pointer + errors + symlink)
  const cfgRepo = policyFixture(t, "ticket/demo-01");
  cfgRepo.git("switch", "--quiet", "main");
  cfgRepo.write("data.json", JSON.stringify({ "a/b": { "c~d": 1 }, free: "ok" }));
  cfgRepo.write("whole.json", JSON.stringify({ v: 1 }));
  cfgRepo.write(
    "superman.config.json",
    JSON.stringify({
      paths: {
        protected: ["custom/**"],
        protectedFields: [
          { file: "data.json", pointers: ["/a~1b/c~0d"] },
          { file: "whole.json", pointers: [""] },
        ],
      },
    }),
  );
  cfgRepo.git("add", "--all");
  cfgRepo.git("commit", "--quiet", "-m", "configured policy");
  cfgRepo.git("update-ref", "refs/remotes/origin/main", "HEAD");
  cfgRepo.git("switch", "--quiet", "-C", "ticket/demo-01");

  // Unprotected field change passes
  cfgRepo.write("data.json", JSON.stringify({ "a/b": { "c~d": 1 }, free: "changed" }));
  assert.equal(cfgRepo.check().status, 0);

  // Protected field & custom protected glob refused
  cfgRepo.write("data.json", JSON.stringify({ "a/b": { "c~d": 2 } }));
  cfgRepo.write("whole.json", JSON.stringify({ v: 2 }));
  cfgRepo.write("custom/file.txt", "blocked\n");
  const rCfg = cfgRepo.check();
  assert.equal(rCfg.status, 1, rCfg.output);
  assert.match(rCfg.output, /Protected field \/a~1b\/c~0d/u);
  assert.match(rCfg.output, /Protected field {2}added, removed or changed/u);
  assert.match(rCfg.output, /custom\/file\.txt::G4: ticket PRs may not touch protected paths/u);

  // Invalid superman.config.json protectedFields & protected paths & symlinked field file
  const cfgBad = policyFixture(t, "ticket/demo-01");
  cfgBad.git("switch", "--quiet", "main");
  cfgBad.write(
    "superman.config.json",
    JSON.stringify({ paths: { protected: [123], protectedFields: [{ file: "bad.json", pointers: ["/~2"] }] } }),
  );
  cfgBad.git("add", "--all");
  cfgBad.git("commit", "--quiet", "-m", "bad config");
  cfgBad.git("update-ref", "refs/remotes/origin/main", "HEAD");
  cfgBad.git("switch", "--quiet", "-C", "ticket/demo-01");
  const rCfgBad = cfgBad.check();
  assert.equal(rCfgBad.status, 1, rCfgBad.output);
  assert.match(rCfgBad.output, /Cannot establish configured protected paths/u);
  assert.match(rCfgBad.output, /Cannot verify protected fields/u);

  const cfgLink = policyFixture(t, "ticket/demo-01");
  cfgLink.git("switch", "--quiet", "main");
  cfgLink.write("real.json", '{"k":1}');
  symlinkSync("real.json", join(cfgLink.root, "linked.json"));
  cfgLink.write(
    "superman.config.json",
    JSON.stringify({ paths: { protectedFields: [{ file: "linked.json", pointers: ["/k"] }] } }),
  );
  cfgLink.git("add", "--all");
  cfgLink.git("commit", "--quiet", "-m", "symlink field");
  cfgLink.git("update-ref", "refs/remotes/origin/main", "HEAD");
  cfgLink.git("switch", "--quiet", "-C", "ticket/demo-01");
  const rCfgLink = cfgLink.check();
  assert.equal(rCfgLink.status, 1, rCfgLink.output);
  assert.match(rCfgLink.output, /Protected-field files must be regular files/u);
});

test("Deno pr-policy enforces effectivePolicy JSONC, extends/references, executablePolicyRefs, hook configs, and policyInputs", async (t) => {
  // Valid JSONC with line comment, block comment, trailing comma, array extends, and references
  const validClosure = policyFixture(t, "ticket/demo-01");
  validClosure.git("switch", "--quiet", "main");
  validClosure.write("base1.json", '{ /* block */ "compilerOptions": { "strict": true, }, // line\n}\n');
  validClosure.write("sub/tsconfig.json", "{}\n");
  validClosure.write(
    "tsconfig.json",
    '{ "extends": ["./base1.json"], "references": [{ "path": "sub" }] } // eof comment',
  );
  validClosure.git("add", "--all");
  validClosure.git("commit", "--quiet", "-m", "valid closure");
  validClosure.git("update-ref", "refs/remotes/origin/main", "HEAD");
  validClosure.git("switch", "--quiet", "-C", "ticket/demo-01");
  assert.equal(validClosure.check().status, 0);
  // Modifying transitively extended base1.json on ticket is refused!
  validClosure.write("base1.json", "{}\n");
  const rTrans = validClosure.check();
  assert.equal(rTrans.status, 1, rTrans.output);
  assert.match(rTrans.output, /base1\.json::G4: ticket PRs may not touch protected paths/u);

  const badCases: Array<[string, (repo: ReturnType<typeof policyFixture>) => void, RegExp]> = [
    ["unterminated JSONC comment", (r) => r.write("tsconfig.json", '{ "a": 1 /* open'), /Unterminated policy comment/u],
    ["non-object JSONC", (r) => r.write("tsconfig.json", "[1, 2]"), /Expected a policy object/u],
    ["invalid extends type", (r) => r.write("tsconfig.json", '{ "extends": 42 }'), /Invalid policy extends/u],
    [
      "invalid compiler reference",
      (r) => r.write("tsconfig.json", '{ "references": [{}] }'),
      /Invalid compiler reference/u,
    ],
    [
      "policy in writable knowledge root",
      (r) => {
        r.write("wiki/base.md", "{}\n");
        r.write("tsconfig.json", '{ "extends": "./wiki/base.md" }');
      },
      /Governing policy cannot live under writable knowledge roots/u,
    ],
    [
      "symlinked effective policy file",
      (r) => {
        r.write("real-tsconfig.json", "{}\n");
        symlinkSync("real-tsconfig.json", join(r.root, "tsconfig.json"));
      },
      /Effective policy inputs must exist as regular files/u,
    ],
    [
      "executable config with comment or template",
      (r) => r.write("vitest.config.ts", "// comment\nexport default {};\n"),
      /Executable policy comments, slash expressions and templates/u,
    ],
    [
      "executable config with dynamic import",
      (r) => r.write("vitest.config.ts", "export default import(name);\n"),
      /Dynamic policy input loading/u,
    ],
    [
      "executable config with process capability",
      (r) => r.write("vitest.config.ts", "export default process.env;\n"),
      /Module-loader capabilities, computed access and escaped identifiers/u,
    ],
    [
      "executable config with escaped ref",
      (r) => r.write("vitest.config.ts", 'import "./a\\\\b.ts";\nexport default {};\n'),
      /Escaped policy identities/u,
    ],
    [
      "executable config importing node:fs",
      (r) => r.write("vitest.config.ts", 'import "node:fs";\nexport default {};\n'),
      /Filesystem policy loading/u,
    ],
    [
      "executable config importing node:module",
      (r) => r.write("vitest.config.ts", 'import "node:module";\nexport default {};\n'),
      /Module-loader policy inputs/u,
    ],
    [
      "executable config with absolute/URL ref",
      (r) => r.write("vitest.config.ts", 'import "file:///etc/passwd";\nexport default {};\n'),
      /Absolute\/URL policy inputs/u,
    ],
    [
      "executable config with package alias",
      (r) => r.write("vitest.config.ts", 'import "#local";\nexport default {};\n'),
      /Local package policy aliases/u,
    ],
    [
      "executable config with unreviewed external package",
      (r) => r.write("vitest.config.ts", 'import "evil-pkg";\nexport default {};\n'),
      /Package policy resolution requires reviewed input modeling/u,
    ],
    [
      "policy input escaping repository",
      (r) => r.write("tsconfig.json", '{ "extends": "../outside.json" }'),
      /Policy input escapes the repository/u,
    ],
    [
      "unresolved local policy input",
      (r) => r.write("tsconfig.json", '{ "extends": "./missing.json" }'),
      /Unresolved local policy input/u,
    ],
    [
      "hook config include refused",
      (r) => r.write("lefthook.yml", "extends:\n  - other.yml\n"),
      /Hook include\/remote closure requires reviewed activation/u,
    ],
    [
      "invalid bootstrap policyInputs",
      (r) => r.write(".superman/ci/bootstrap.json", JSON.stringify({ policyInputs: ["../bad"] })),
      /Cannot establish reviewed policy input inventory/u,
    ],
  ];

  for (const [name, mutate, expected] of badCases) {
    await t.test(name, (t) => {
      const repo = policyFixture(t, "spec/demo");
      mutate(repo);
      const res = repo.check();
      assert.equal(res.status, 1, res.output);
      assert.match(res.output, expected);
    });
  }
});
