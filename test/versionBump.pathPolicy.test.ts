import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { evaluatePathPolicy, type PathPolicyOptions } from "../src/gates/pathPolicy.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { renderRootPluginManifest } from "../src/releaseVersion.ts";
import { DERIVED_RELEASE_VERSION_PATHS } from "../src/versionBump.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";
import { git, initRepo } from "./support/git.ts";

vi.setConfig({ testTimeout: 660_000, hookTimeout: 660_000 });

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function atomicVersionSet(version: string): Record<string, string> {
  return {
    "plugin.json": `${JSON.stringify(renderRootPluginManifest({ version }), null, 2)}\n`,
    "package.json": `${JSON.stringify(
      {
        name: "fixture",
        version,
        devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
      },
      null,
      2,
    )}\n`,
    ".claude-plugin/plugin.json": `${JSON.stringify(
      {
        name: "superman",
        version,
        description: "Superman overlay skills.",
        author: { name: "r3dlex" },
        repository: "https://github.com/r3dlex/superman",
        license: "MIT",
      },
      null,
      2,
    )}\n`,
    ".codex-plugin/plugin.json": `${JSON.stringify(
      {
        name: "superman",
        version,
        description: "Superman overlay skills.",
        skills: "./skills/",
      },
      null,
      2,
    )}\n`,
    "superman.lock.json": `${JSON.stringify(
      {
        version: 1,
        pocock: { repo: "mattpocock/skills", sha: "59db609eb1e18aaf59b63284d0e52255aff0c63c", files: {} },
        overlay: { repo: "r3dlex/superman", version, files: { "skills/ship/SKILL.md": "hash-1" } },
        tools: {},
      },
      null,
      2,
    )}\n`,
    "src/version.ts": `export const RELEASE_VERSION = "${version}";\nexport const RELEASE_VERSION_LINE = \`superman \${RELEASE_VERSION}\\n\`;\n`,
  };
}

function buildUnifiedZeroDiff(before: string | undefined, after: string | undefined): string {
  const oldLines = before === undefined ? [] : before.replace(/\n$/u, "").split("\n");
  const newLines = after === undefined ? [] : after.replace(/\n$/u, "").split("\n");
  const max = Math.max(oldLines.length, newLines.length);
  const hunks: string[] = [];
  for (let i = 0; i < max; i += 1) {
    if (oldLines[i] === newLines[i]) continue;
    const removed = oldLines[i] !== undefined ? `-${oldLines[i]}\n` : "";
    const added = newLines[i] !== undefined ? `+${newLines[i]}\n` : "";
    hunks.push(`@@ -${i + 1},1 +${i + 1},1 @@\n${removed}${added}`);
  }
  return hunks.join("");
}

function createVirtualVersionPolicyRepo(baseOverrides: Record<string, string> = {}) {
  const baseTree: Record<string, string> = {
    ".scratch/demo/spec.md": "# Demo Spec\n",
    ".scratch/demo/issues/01-task.md": "# 01: Task\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    "wiki/log.md": "# Log\n",
    "pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
    "src/app.ts": "export const app = 1;\n",
    ...baseOverrides,
  };

  function evaluate(
    branch: string,
    candidateChanges: Record<string, string | undefined> = {},
    extra: Partial<Omit<PathPolicyOptions, "cwd" | "baseSha" | "candidateSha" | "branch">> = {},
  ) {
    const candTree: Record<string, string> = { ...baseTree };
    for (const [file, value] of Object.entries(candidateChanges)) {
      if (value === undefined) delete candTree[file];
      else candTree[file] = value;
    }

    const trees: Record<string, Record<string, string>> = { base: baseTree, cand: candTree };
    const allFiles = new Set([...Object.keys(baseTree), ...Object.keys(candTree)]);
    const changed = [...allFiles].filter((file) => baseTree[file] !== candTree[file]).sort();

    const { host } = responderHost([
      [
        ({ args }) => args[0] === "ls-tree" && args[1] === "-r" && args[2] === "-z",
        ({ args }) => {
          const tree = trees[args[3] ?? ""];
          if (!tree) return { status: 128 };
          const records = Object.keys(tree)
            .sort()
            .map((file, idx) => `100644 blob ${String(idx + 1).padStart(40, "0")}\t${file}`);
          return { stdout: records.length ? `${records.join("\0")}\0` : "" };
        },
      ],
      [
        ({ args }) => args[0] === "ls-tree" && args[1] === "-z" && args[3] === "--",
        ({ args }) => {
          const file = args[4] ?? "";
          const hit = trees[args[2] ?? ""]?.[file];
          return hit !== undefined ? { stdout: `100644 blob ${"1".repeat(40)}\t${file}\0` } : { stdout: "" };
        },
      ],
      [
        ({ args }) => args[0] === "show" && args[1] !== undefined,
        ({ args }) => {
          const colon = args[1].indexOf(":");
          const rev = args[1].slice(0, colon);
          const file = args[1].slice(colon + 1);
          const hit = trees[rev]?.[file];
          return hit !== undefined ? { stdout: hit } : { status: 128 };
        },
      ],
      [
        ({ args }) => args[0] === "diff" && args[1] === "--name-only",
        () => ({ stdout: changed.length ? `${changed.join("\0")}\0` : "" }),
      ],
      [
        ({ args }) => args[0] === "diff" && args[1] === "-U0",
        ({ args }) => {
          const file = args[5] ?? "";
          return { stdout: buildUnifiedZeroDiff(baseTree[file], candTree[file]) };
        },
      ],
    ]);

    return evaluatePathPolicy({
      cwd: "/virtual-repo",
      baseSha: "base",
      candidateSha: "cand",
      branch,
      target: host,
      ...extra,
    });
  }

  return { evaluate };
}

describe("evaluatePathPolicy — atomic release version-field allowance (ticket 81)", () => {
  test("permits complete atomic major, minor, and patch version-field bumps on ticket PRs even when plugin.json is protected", async () => {
    const repo = createVirtualVersionPolicyRepo({
      ...atomicVersionSet("0.1.0"),
      "superman.config.json": JSON.stringify({
        paths: { protected: ["plugin.json", ".claude-plugin/**", ".codex-plugin/**", "superman.lock.json"] },
      }),
    });

    for (const nextVersion of ["1.0.0", "0.2.0", "0.1.1"]) {
      const res = await repo.evaluate(
        "ticket/demo-01",
        {
          ...atomicVersionSet(nextVersion),
          "src/app.ts": `export const app = "${nextVersion}";\n`,
          ".scratch/demo/issues/01-task.md": "# 01: Task\n\n**Status:** resolved\n\n**Kind:** behavior\n",
        },
        { ticketKind: "behavior", ticketPath: ".scratch/demo/issues/01-task.md" },
      );
      expect(res.status, `${nextVersion}: ${JSON.stringify(res.findings)}`).toBe("pass");
    }
  });

  test("permits complete atomic version-field bumps on chore/skills-* PRs alongside skill, lock hash, and wiki/log.md updates", async () => {
    const repo = createVirtualVersionPolicyRepo({
      ...atomicVersionSet("0.1.0"),
      "skills/ship/SKILL.md": "# Ship v1\n",
    });
    const nextFiles = atomicVersionSet("0.1.1");
    nextFiles["superman.lock.json"] = `${JSON.stringify(
      {
        version: 1,
        pocock: { repo: "mattpocock/skills", sha: "59db609eb1e18aaf59b63284d0e52255aff0c63c", files: {} },
        overlay: { repo: "r3dlex/superman", version: "0.1.1", files: { "skills/ship/SKILL.md": "hash-2" } },
        tools: {},
      },
      null,
      2,
    )}\n`;

    const ok = await repo.evaluate("chore/skills-ship-fix", {
      ...nextFiles,
      "skills/ship/SKILL.md": "# Ship v2\n",
      "wiki/log.md": "# Log\nUpdated ship skill\n",
    });
    expect(ok.status, JSON.stringify(ok.findings)).toBe("pass");
  });

  test("rejects one missing or split derived version field on both ticket/* and chore/skills-* PRs", async () => {
    const repo = createVirtualVersionPolicyRepo(atomicVersionSet("0.1.0"));

    for (const omitted of DERIVED_RELEASE_VERSION_PATHS) {
      const partial = atomicVersionSet("0.2.0");
      delete partial[omitted];
      const ticketRes = await repo.evaluate("ticket/demo-01", partial, {
        ticketKind: "behavior",
        ticketPath: ".scratch/demo/issues/01-task.md",
      });
      expect(ticketRes.status, `ticket missing ${omitted}`).toBe("fail");
      expect(ticketRes.findings.some((f) => f.message.includes(omitted))).toBe(true);

      const choreRes = await repo.evaluate("chore/skills-bump", partial);
      expect(choreRes.status, `chore missing ${omitted}`).toBe("fail");
      expect(choreRes.findings.some((f) => f.message.includes(omitted))).toBe(true);

      const split = { ...atomicVersionSet("0.2.0"), [omitted]: atomicVersionSet("0.1.1")[omitted] };
      const splitRes = await repo.evaluate("ticket/demo-01", split, {
        ticketKind: "behavior",
        ticketPath: ".scratch/demo/issues/01-task.md",
      });
      expect(splitRes.status, `ticket split ${omitted}`).toBe("fail");
      expect(splitRes.findings.some((f) => f.message.includes(omitted))).toBe(true);
    }
  });

  test("rejects non-version field edits, skipped/decreased steps, protected package pointers, knowledge tickets, and chore/wiki bumps", async () => {
    const repo = createVirtualVersionPolicyRepo({
      ...atomicVersionSet("0.2.0"),
      "superman.config.json": JSON.stringify({
        paths: {
          protected: ["plugin.json", ".claude-plugin/**", ".codex-plugin/**", "superman.lock.json"],
          protectedFields: [{ file: "package.json", pointers: ["/devDependencies/vitest"] }],
        },
      }),
    });

    expect((await repo.evaluate("ticket/demo-01", atomicVersionSet("0.4.0"), { ticketKind: "behavior" })).status).toBe(
      "fail",
    );
    expect((await repo.evaluate("ticket/demo-01", atomicVersionSet("0.1.0"), { ticketKind: "behavior" })).status).toBe(
      "fail",
    );

    const rootMetaEdit = atomicVersionSet("0.3.0");
    rootMetaEdit["plugin.json"] = `${JSON.stringify(
      { ...renderRootPluginManifest({ version: "0.3.0" }), description: "Tampered root metadata." },
      null,
      2,
    )}\n`;
    const rootMetaRes = await repo.evaluate("ticket/demo-01", rootMetaEdit, { ticketKind: "behavior" });
    expect(rootMetaRes.status).toBe("fail");
    expect(rootMetaRes.findings.some((f) => f.file === "plugin.json")).toBe(true);

    const claudeMetaEdit = atomicVersionSet("0.3.0");
    claudeMetaEdit[".claude-plugin/plugin.json"] = `${JSON.stringify(
      {
        name: "superman",
        version: "0.3.0",
        description: "Tampered claude description.",
        author: { name: "r3dlex" },
        repository: "https://github.com/r3dlex/superman",
        license: "MIT",
      },
      null,
      2,
    )}\n`;
    expect((await repo.evaluate("ticket/demo-01", claudeMetaEdit, { ticketKind: "behavior" })).status).toBe("fail");

    const lockTamper = atomicVersionSet("0.3.0");
    lockTamper["superman.lock.json"] = `${JSON.stringify(
      {
        version: 1,
        pocock: { repo: "mattpocock/skills", sha: "tampered", files: {} },
        overlay: { repo: "r3dlex/superman", version: "0.3.0", files: { "skills/ship/SKILL.md": "hash-1" } },
        tools: {},
      },
      null,
      2,
    )}\n`;
    expect((await repo.evaluate("ticket/demo-01", lockTamper, { ticketKind: "behavior" })).status).toBe("fail");

    const pkgProtectedTamper = atomicVersionSet("0.3.0");
    pkgProtectedTamper["package.json"] = `${JSON.stringify(
      {
        name: "fixture",
        version: "0.3.0",
        devDependencies: { vitest: "9.9.9", lefthook: "2.2.2" },
      },
      null,
      2,
    )}\n`;
    const pkgTamperRes = await repo.evaluate("ticket/demo-01", pkgProtectedTamper, { ticketKind: "behavior" });
    expect(pkgTamperRes.status).toBe("fail");
    expect(pkgTamperRes.findings.some((f) => f.message.includes("/devDependencies/vitest"))).toBe(true);

    const chorePkgTamper = atomicVersionSet("0.3.0");
    chorePkgTamper["package.json"] = `${JSON.stringify(
      {
        name: "fixture",
        version: "0.3.0",
        description: "extra field on chore/skills",
        devDependencies: { vitest: "5.0.5", lefthook: "2.2.2" },
      },
      null,
      2,
    )}\n`;
    expect((await repo.evaluate("chore/skills-bump", chorePkgTamper)).status).toBe("fail");

    const choreConstTamper = atomicVersionSet("0.3.0");
    choreConstTamper["src/version.ts"] += "export const INJECTED = 1;\n";
    expect((await repo.evaluate("chore/skills-bump", choreConstTamper)).status).toBe("fail");

    const knowledgeBroken = await repo.evaluate(
      "ticket/demo-01",
      { "plugin.json": "{broken", "src/version.ts": "broken" },
      {
        ticketKind: "knowledge",
        ticketPath: ".scratch/demo/issues/01-task.md",
      },
    );
    expect(knowledgeBroken.status).toBe("fail");
    expect(knowledgeBroken.findings).toEqual([
      {
        file: "plugin.json",
        message: "G4: knowledge tickets may only change wiki/candidate content and their own Status line",
      },
      {
        file: "src/version.ts",
        message: "G4: knowledge tickets may only change wiki/candidate content and their own Status line",
      },
    ]);

    const choreUnchangedPluginEdit = await repo.evaluate("chore/skills-bump", {
      "plugin.json": `${JSON.stringify({ ...renderRootPluginManifest({ version: "0.2.0" }), description: "Edited." }, null, 2)}\n`,
    });
    expect(choreUnchangedPluginEdit.status).toBe("fail");
    expect(choreUnchangedPluginEdit.findings).toEqual([
      {
        file: "plugin.json",
        message: "G4: chore/skills-* PRs may only change canonical skills, manifests/catalogs, lock and wiki/log.md",
      },
    ]);

    expect((await repo.evaluate("chore/wiki-refresh", atomicVersionSet("0.3.0"))).status).toBe("fail");
  });

  test("gate pre-commit staged preflight rejects partial staged version bumps and passes complete atomic bumps", async () => {
    const cwd = initRepo("superman-precommit-atomic-version-");
    directories.push(cwd);
    const write = (file: string, content: string) => {
      const full = join(cwd, file);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    };
    write("node_modules/.bin/archgate", "#!/usr/bin/env node\nprocess.exit(0);\n");
    chmodSync(join(cwd, "node_modules/.bin/archgate"), 0o755);
    write("tools/fake.mjs", "#!/usr/bin/env node\nprocess.exit(0);\n");
    write(
      "superman.config.json",
      `${JSON.stringify(
        {
          $schema: "file:///release/schema/config.v1.json",
          version: 1,
          forge: {
            kind: "github",
            repo: "r3dlex/demo",
            baseBranch: "main",
            requiredChecks: [{ workflow: ".github/workflows/ci.yml", job: "gates", app: "github-actions" }],
          },
          identity: { approvers: ["alice"], agent: { mode: "machine-user", login: "bot" } },
          paths: {
            whyAdrs: "docs/adr",
            glossary: "GLOSSARY.md",
            rules: ".archgate/adrs",
            tests: ["test/**/*.test.ts"],
            testSupport: ["test/**"],
            protected: ["plugin.json", ".claude-plugin/**", ".codex-plugin/**", "superman.lock.json"],
            protectedFields: [],
          },
          gates: {
            typecheck: ["node", "tools/fake.mjs", "typecheck"],
            lint: ["node", "tools/fake.mjs", "lint"],
            lintStaged: ["node", "tools/fake.mjs", "lint", "--staged"],
            test: ["node", "tools/fake.mjs", "test"],
            testRelated: ["node", "tools/fake.mjs", "testRelated"],
            knip: { enabled: false },
            jscpd: { enabled: false },
            archgate: { strict: false },
            comments: { enabled: false },
          },
        },
        null,
        2,
      )}\n`,
    );
    write(".scratch/demo/spec.md", "# Spec\n");
    write(
      ".scratch/demo/issues/01-task.md",
      "# 01: Task\n\n**Blocked by:** None\n\n**Status:** ready-for-agent\n\n**Kind:** behavior\n",
    );
    for (const [rel, content] of Object.entries(atomicVersionSet("0.1.0"))) write(rel, content);
    git(cwd, "add", "--all");
    git(cwd, "commit", "-qm", "seed");
    const baseSha = git(cwd, "rev-parse", "HEAD");
    git(cwd, "update-ref", "refs/remotes/origin/main", baseSha);
    git(cwd, "switch", "-q", "-c", "ticket/demo-01");

    const bumped = atomicVersionSet("0.2.0");
    for (const [rel, content] of Object.entries(bumped)) {
      if (rel !== "superman.lock.json") write(rel, content);
    }
    git(cwd, "add", "--all");

    const cleanEnv = { ...process.env, ARCHGATE_BIN: "" };
    const partialOutcome = await preCommit(cwd, { host: nodeHost(), env: cleanEnv });
    expect(partialOutcome.code, partialOutcome.stderr).toBe(1);
    expect(partialOutcome.stderr).toContain("superman.lock.json");

    write("superman.lock.json", bumped["superman.lock.json"]);
    git(cwd, "add", "superman.lock.json");
    const fullOutcome = await preCommit(cwd, { host: nodeHost(), env: cleanEnv });
    expect(fullOutcome.code, fullOutcome.stderr).toBe(0);
  }, 660_000);
});
