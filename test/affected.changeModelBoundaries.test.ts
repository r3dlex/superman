import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test, vi } from "vitest";
import { runAffectedCommand } from "../src/affected/cli.ts";
import {
  buildForceFullRecord,
  classifyForceFullPath,
  compareText,
  isIgnorableDocumentation,
  normalizeRepoPath,
} from "../src/affected/forceFull.ts";
import {
  collectBranchDiff,
  collectStagedDiff,
  type DiffCollection,
  parseNameStatusZ,
} from "../src/affected/gitDiff.ts";
import { evaluateChangeModel } from "../src/affected/model.ts";
import { selectMutationFromChangeModel } from "../src/affected/mutationConsumer.ts";
import { expandChangedPaths, resolveProviders } from "../src/affected/providers.ts";
import {
  canReuseSelectionModel,
  computeModelHash,
  computeTargetIdentities,
  resolveRuntimeIdentity,
} from "../src/affected/runtimeIdentity.ts";
import type { AffectedProvider, AffectedReceiptBlock, AffectedTarget, RepoContext } from "../src/affected/types.ts";
import type { SupermanConfig } from "../src/config.ts";
import { type DirectGateContext, runG2TypecheckAndTests } from "../src/gates/directGates.ts";
import { type GateRunnerOptions, runStageGate } from "../src/gates/gateRunner.ts";
import { preCommit } from "../src/gates/preCommit.ts";
import { evaluateFullStageQuality, type StageQualityOptions } from "../src/gates/stageQuality.ts";
import { configTemplate } from "../src/templates/config.ts";
import { RELEASE_VERSION } from "../src/version.ts";
import { cleanAffectedEnv } from "./support/affectedEnv.ts";
import { responderHost } from "./support/execHost.ts";

vi.setConfig({ testTimeout: 1_320_000, hookTimeout: 1_320_000 });

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeConfig(affected?: Record<string, unknown>, pathsPatch?: Record<string, unknown>): SupermanConfig {
  const parsed = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  (parsed.gates as Record<string, unknown>).comments = { enabled: false };
  if (affected !== undefined) parsed.affected = affected;
  if (pathsPatch) {
    parsed.paths = { ...(parsed.paths as Record<string, unknown>), ...pathsPatch };
  }
  return parsed as unknown as SupermanConfig;
}

function makeDiff(overrides: Partial<DiffCollection> = {}): DiffCollection {
  return {
    base: "1".repeat(40),
    head: "2".repeat(40),
    testedMergeSha: "2".repeat(40),
    evaluatedSha: "2".repeat(40),
    branch: "ticket/demo-12",
    baseBranchPush: false,
    staged: false,
    changedFiles: [],
    baseFiles: ["apps/a/index.ts"],
    candidateFiles: ["apps/a/index.ts"],
    evaluatedFiles: ["apps/a/index.ts"],
    snapshotHash: `sha256-${"a".repeat(64)}`,
    readContent: async (_path: string) => undefined,
    readBlob: async (_rev: string, _path: string) => undefined,
    ...overrides,
  };
}

function makeRepoCtx(
  config: SupermanConfig,
  baseFiles: string[],
  candidateFiles: string[],
  blobs: Record<string, string> = {},
): RepoContext {
  return {
    root: "/repo",
    config,
    baseFiles,
    candidateFiles,
    readBlob: async (_rev: string, path: string) => blobs[path],
  };
}

describe("affected/forceFull classification, normalization, and record ordering", () => {
  test("compareText returns -1, 1, or 0 for a smaller, larger, or equal string", () => {
    expect(compareText("a", "b")).toBe(-1);
    expect(compareText("b", "a")).toBe(1);
    expect(compareText("a", "a")).toBe(0);
  });

  test("normalizeRepoPath reduces . and ./ to an empty path, keeps a trailing slash, and composes characters to NFC", () => {
    expect(normalizeRepoPath(".")).toBe("");
    expect(normalizeRepoPath("./")).toBe("");
    expect(normalizeRepoPath("")).toBe("");
    expect(normalizeRepoPath("docs/adr/")).toBe("docs/adr/");
    expect(normalizeRepoPath("cafe\u0301.ts")).toBe("caf\u00e9.ts");
  });

  test("classifyForceFullPath puts empty, root, parent, escaping, and absolute paths in the policy group even without configured policy paths", () => {
    const bareCfg = makeConfig(
      { enabled: true, providers: ["glob"], typecheck: { mode: "verified-projects" }, globs: [] },
      { whyAdrs: "", rules: "", protected: [], protectedFields: [] },
    );
    expect(classifyForceFullPath("", bareCfg)).toMatchObject({ group: "policy", file: "." });
    expect(classifyForceFullPath(".", bareCfg)).toMatchObject({ group: "policy", file: "." });
    expect(classifyForceFullPath("./", bareCfg)).toMatchObject({ group: "policy", file: "./" });
    expect(classifyForceFullPath("..", bareCfg)).toMatchObject({ group: "policy", file: ".." });
    expect(classifyForceFullPath("../escape.ts", bareCfg)).toMatchObject({ group: "policy", file: "../escape.ts" });
    expect(classifyForceFullPath("/etc/passwd", bareCfg)).toMatchObject({ group: "policy", file: "/etc/passwd" });
  });

  test("classifyForceFullPath matches built-in force-full groups case-insensitively and leaves an ordinary source file unclassified", () => {
    const bareCfg = makeConfig(
      { enabled: true, providers: ["glob"], typecheck: { mode: "verified-projects" }, globs: [] },
      { whyAdrs: "", rules: "", protected: [], protectedFields: [] },
    );
    expect(classifyForceFullPath(".DENO-VERSION", bareCfg)).toMatchObject({ group: "deno-runtime" });
    expect(classifyForceFullPath("PNPM-LOCK.YAML", bareCfg)).toMatchObject({ group: "lock-toolchain" });
    expect(classifyForceFullPath("TSCONFIG.JSON", bareCfg)).toMatchObject({ group: "root-build" });
    expect(classifyForceFullPath(".MOON/WORKSPACE.YML", bareCfg)).toMatchObject({ group: "provider-global" });
    expect(classifyForceFullPath("codeowners", bareCfg)).toMatchObject({ group: "policy", file: "codeowners" });
    expect(classifyForceFullPath("src/ordinary.ts", bareCfg)).toBeUndefined();
  });

  test("classifyForceFullPath honors custom policy dirs and canonical lowercase knowledge exceptions while keeping case aliases protected", () => {
    const customCfg = makeConfig(
      { enabled: true, providers: ["glob"], typecheck: { mode: "verified-projects" }, globs: [] },
      {
        whyAdrs: "arch/adrs/",
        rules: "",
        protected: ["wiki/**", ".superman/**", "custom/secret/**"],
        protectedFields: [
          { file: "first.json", pointers: ["/a"] },
          { file: "second.json", pointers: ["/b"] },
        ],
      },
    );
    expect(classifyForceFullPath("wiki/note.md", customCfg)).toBeUndefined();
    expect(classifyForceFullPath("WIKI/NOTE.MD", customCfg)).toMatchObject({ group: "policy", file: "WIKI/NOTE.MD" });
    expect(classifyForceFullPath("wiki/note.MD", customCfg)).toMatchObject({ group: "policy", file: "wiki/note.MD" });
    expect(classifyForceFullPath(".SUPERMAN/vault/candidates/evil.md", customCfg)).toMatchObject({
      group: "policy",
      file: ".SUPERMAN/vault/candidates/evil.md",
    });
    expect(classifyForceFullPath("ARCH/ADRS/01.MD", customCfg)).toMatchObject({ group: "policy" });
    expect(classifyForceFullPath("CUSTOM/SECRET/KEY.TXT", customCfg)).toMatchObject({ group: "policy" });
    expect(classifyForceFullPath("SECOND.JSON", customCfg)).toMatchObject({ group: "policy" });
    expect(classifyForceFullPath("normal/app.ts", customCfg)).toBeUndefined();
  });

  test("isIgnorableDocumentation honors declaredAssets, rule runtimeAssets/nonImportInputs, links, forceFull, case aliases, blanket markdown defense, and empty ignore", () => {
    const cfg = makeConfig({
      enabled: true,
      providers: ["glob"],
      typecheck: { mode: "verified-projects" },
      ignore: ["./docs/**", "Skills/**", "**/*.md", "*.md", "/**.md", "**/*.MD"],
      links: [{ from: "./docs/linked/**", to: ["glob:t"] }],
      globs: [
        {
          match: "test/a.test.ts",
          target: "t",
          runtimeAssets: ["./docs/rt/**"],
          nonImportInputs: ["./docs/ni/**"],
          test: ["pnpm", "exec", "vitest", "run", "test/a.test.ts"],
        },
      ],
    });
    expect(isIgnorableDocumentation("docs/declared.md", cfg, new Set(["./docs/Declared.md"]))).toBe(false);
    expect(isIgnorableDocumentation("docs/DECLARED.md", cfg, new Set(["./docs/Declared.md"]))).toBe(false);
    expect(isIgnorableDocumentation("docs/CAF\u00c9.md", cfg, new Set(["docs/cafe\u0301.md"]))).toBe(false);
    expect(isIgnorableDocumentation("Skills/ship/SKILL.md", cfg)).toBe(false);
    expect(isIgnorableDocumentation("docs/rt/skill.md", cfg)).toBe(false);
    expect(isIgnorableDocumentation("docs/RT/skill.md", cfg)).toBe(false);
    expect(isIgnorableDocumentation("docs/ni/schema.md", cfg)).toBe(false);
    expect(isIgnorableDocumentation("docs/NI/schema.md", cfg)).toBe(false);
    expect(isIgnorableDocumentation("docs/linked/guide.md", cfg)).toBe(false);
    expect(isIgnorableDocumentation("docs/LINKED/guide.md", cfg)).toBe(false);
    expect(isIgnorableDocumentation("docs/adr/0001.md", cfg)).toBe(false);
    expect(isIgnorableDocumentation("docs/plain.md", cfg)).toBe(true);
    expect(isIgnorableDocumentation("docs/plain.md", cfg, new Set(["./docs/Declared.md"]))).toBe(true);
    expect(isIgnorableDocumentation("README.md", cfg)).toBe(false);
    expect(isIgnorableDocumentation("other/plain.md", cfg)).toBe(false);

    const noIgnoreCfg = makeConfig({
      enabled: true,
      providers: ["glob"],
      typecheck: { mode: "verified-projects" },
      ignore: [],
      globs: [],
    });
    expect(isIgnorableDocumentation("docs/plain.md", noIgnoreCfg)).toBe(false);
  });

  test("buildForceFullRecord deduplicates and orders triggers by rank, file, provider, and reason", () => {
    const rec = buildForceFullRecord([
      { group: "unclaimed", file: "a.ts", reason: "a" },
      { group: "policy", file: "z.ts", reason: "z" },
      { group: "unclaimed", reason: "same" },
      { group: "unclaimed", file: "a.ts", reason: "same" },
      { group: "unclaimed", file: "b.ts", reason: "a" },
      { group: "provider-error", reason: "r" },
      { group: "provider-error", provider: "b", reason: "same" },
      { group: "provider-error", provider: "a", reason: "same" },
    ]);
    expect(rec?.triggers).toEqual([
      { group: "provider-error", reason: "r" },
      { group: "provider-error", provider: "a", reason: "same" },
      { group: "provider-error", provider: "b", reason: "same" },
      { group: "policy", file: "z.ts", reason: "z" },
      { group: "unclaimed", reason: "same" },
      { group: "unclaimed", file: "a.ts", reason: "a" },
      { group: "unclaimed", file: "a.ts", reason: "same" },
      { group: "unclaimed", file: "b.ts", reason: "a" },
    ]);
  });

  test("buildForceFullRecord keeps the order of providers that already arrive sorted", () => {
    const recAsc = buildForceFullRecord([
      { group: "provider-error", provider: "a", reason: "same" },
      { group: "provider-error", provider: "b", reason: "same" },
    ]);
    expect(recAsc?.triggers.map((t: { provider?: string }) => t.provider)).toEqual(["a", "b"]);
  });
});

describe("affected/cli human output formatting", () => {
  function makeCliFormatFixture(): { dir: string; sha: string } {
    const dir = mkdtempSync(join(tmpdir(), "superman-cli-fmt-"));
    dirs.push(dir);
    const sha = "a".repeat(40);
    const cfg = makeConfig({
      enabled: true,
      providers: "auto",
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "app",
            root: "apps",
            match: ["apps/**"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "apps/tsconfig.json"],
          },
        ],
      },
      globs: [{ match: "apps/**", target: "app", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
    });
    cfg.gates.typecheck = ["pnpm", "exec", "tsrs", "--noEmit", "-p", "apps/tsconfig.json"];
    writeFileSync(join(dir, "superman.config.json"), `${JSON.stringify(cfg, null, 2)}\n`);
    return { dir, sha };
  }

  test("runAffectedCommand prints renamed files, target reasons, and no typecheckFallback line for a verified typecheck", async () => {
    const { dir, sha } = makeCliFormatFixture();
    const verifiedHost = responderHost(
      [
        [({ args }: { args: string[] }) => args[1] === "--show-toplevel", { stdout: `${dir}\n` }],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${sha}\n` }],
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/x-01\n" }],
        [({ args }: { args: string[] }) => args[0] === "merge-base", { stdout: `${sha}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "R100\0apps/old.ts\0apps/new.ts\0" }],
        [({ args }: { args: string[] }) => args[0] === "ls-tree", { stdout: `100644 blob ${sha}\tapps/new.ts\0` }],
        [
          ({ args }: { args: string[] }) => args[0] === "show" && args[1] === `${sha}:apps/tsconfig.json`,
          { stdout: '{"compilerOptions":{"composite":true}}\n' },
        ],
      ],
      dir,
    );
    const okRes = await runAffectedCommand(["--base", sha], {
      cwd: dir,
      host: verifiedHost.host,
      env: cleanAffectedEnv(),
    });
    expect(okRes.code, okRes.stderr).toBe(0);
    expect(okRes.stdout).toContain("changedFiles (1):\n  R apps/new.ts (from apps/old.ts)\n");
    expect(okRes.stdout).toContain("targets (2):\n");
    expect(okRes.stdout).toContain("    reason: apps/new.ts");
    expect(okRes.stdout).not.toContain("typecheckFallback:");
  });

  test("runAffectedCommand prints the forceFull group and file and the typecheckFallback line for a policy change", async () => {
    const { dir, sha } = makeCliFormatFixture();
    const ffHost = responderHost(
      [
        [({ args }: { args: string[] }) => args[1] === "--show-toplevel", { stdout: `${dir}\n` }],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${sha}\n` }],
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/x-01\n" }],
        [({ args }: { args: string[] }) => args[0] === "merge-base", { stdout: `${sha}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "M\0biome.json\0" }],
        [({ args }: { args: string[] }) => args[0] === "ls-tree", { stdout: `100644 blob ${sha}\tbiome.json\0` }],
      ],
      dir,
    );
    const ffRes = await runAffectedCommand(["--base", sha], {
      cwd: dir,
      host: ffHost.host,
      env: cleanAffectedEnv(),
    });
    expect(ffRes.code, ffRes.stderr).toBe(0);
    expect(ffRes.stdout).toContain("  M biome.json\n");
    expect(ffRes.stdout).toContain("forceFull: group=policy file=biome.json (");
    expect(ffRes.stdout).toContain("typecheckFallback: pnpm exec tsrs --noEmit -p apps/tsconfig.json (");
  });
});

describe("affected/gitDiff parsing, staged diffs, and branch diff resolution", () => {
  test("parseNameStatusZ handles truncated records, leading NUL, and sorts same-path oldPaths in both orders", () => {
    expect(parseNameStatusZ("R100\0only-old")).toEqual([]);
    expect(parseNameStatusZ("R100")).toEqual([]);
    expect(parseNameStatusZ("M")).toEqual([]);
    expect(parseNameStatusZ("\0M\0a.ts")).toEqual([{ path: "a.ts", status: "M" }]);
    expect(parseNameStatusZ(["R100", "b.ts", "dst.ts", "M", "dst.ts", "R100", "a.ts", "dst.ts"].join("\0"))).toEqual([
      { path: "dst.ts", status: "M" },
      { oldPath: "a.ts", path: "dst.ts", status: "R" },
      { oldPath: "b.ts", path: "dst.ts", status: "R" },
    ]);
    expect(parseNameStatusZ(["R100", "a.ts", "dst.ts", "R100", "b.ts", "dst.ts"].join("\0"))).toEqual([
      { oldPath: "a.ts", path: "dst.ts", status: "R" },
      { oldPath: "b.ts", path: "dst.ts", status: "R" },
    ]);
    expect(parseNameStatusZ(["R100", "b.ts", "dst.ts", "R100", "a.ts", "dst.ts"].join("\0"))).toEqual([
      { oldPath: "a.ts", path: "dst.ts", status: "R" },
      { oldPath: "b.ts", path: "dst.ts", status: "R" },
    ]);
  });

  test("collectStagedDiff hashes staged OIDs whatever the listing order, sorts base and candidate files, and reads staged content, a missing file as undefined, and blobs", async () => {
    const sha = "a".repeat(40);
    const sha2 = "e".repeat(40);
    const makeStaged = (
      lsOut: string,
      treeOut = [`100644 blob ${sha}\tz.ts`, `100644 blob ${sha}\ta.ts`, ""].join("\0"),
    ) =>
      responderHost(
        [
          [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/x-01\n" }],
          [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${sha}\n` }],
          [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "M\0apps/a.ts\0" }],
          [({ args }: { args: string[] }) => args[0] === "ls-files", { stdout: lsOut }],
          [({ args }: { args: string[] }) => args[0] === "ls-tree", { stdout: treeOut }],
          [({ args }: { args: string[] }) => args[0] === "show" && args[1] === ":apps/a.ts", { stdout: "staged-body" }],
          [
            ({ args }: { args: string[] }) => args[0] === "show" && args[1] === ":missing.ts",
            { status: 128, stderr: "" },
          ],
          [
            ({ args }: { args: string[] }) => args[0] === "show" && args[1] === `${sha}:apps/a.ts`,
            { stdout: "blob-body" },
          ],
        ],
        "/repo",
      );
    const r1 = await collectStagedDiff("/repo", {
      host: makeStaged([`100644 ${sha} 0\t./b.ts`, `100644 ${sha} 0\ta.ts`, ""].join("\0")).host,
      env: cleanAffectedEnv(),
    });
    const r2 = await collectStagedDiff("/repo", {
      host: makeStaged([`100644 ${sha} 0\ta.ts`, `100644 ${sha} 0\tb.ts`, ""].join("\0")).host,
      env: cleanAffectedEnv(),
    });
    const rDiffOid = await collectStagedDiff("/repo", {
      host: makeStaged([`100644 ${sha2} 0\ta.ts`, `100644 ${sha} 0\tb.ts`, ""].join("\0")).host,
      env: cleanAffectedEnv(),
    });
    expect(r1.ok && r2.ok && rDiffOid.ok).toBe(true);
    if (r1.ok && r2.ok && rDiffOid.ok) {
      expect(r1.diff.staged).toBe(true);
      expect(r1.diff.baseBranchPush).toBe(false);
      expect(r1.diff.baseFiles).toEqual(["a.ts", "z.ts"]);
      expect(r1.diff.candidateFiles).toEqual(["a.ts", "b.ts"]);
      expect(r1.diff.snapshotHash).toBe(r2.diff.snapshotHash);
      expect(r1.diff.snapshotHash).not.toBe(rDiffOid.diff.snapshotHash);
      expect(await r1.diff.readContent("apps/a.ts")).toBe("staged-body");
      expect(await r1.diff.readContent("missing.ts")).toBeUndefined();
      expect(await r1.diff.readBlob(sha, "apps/a.ts")).toBe("blob-body");
    }
  });

  test("collectStagedDiff propagates ENOENT spawn errors and formats trimmed stderr or exit-code fallback messages", async () => {
    const sha = "a".repeat(40);
    const enoentHost = responderHost([[() => true, { throwNotFound: true }]], "/repo");
    const enoentRes = await collectStagedDiff("/repo", { host: enoentHost.host, env: cleanAffectedEnv() });
    expect(enoentRes).toEqual({ ok: false, error: "cannot read staged diff: spawn git ENOENT" });

    const trimErr = responderHost(
      [
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "main\n" }],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${sha}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { status: 128, stderr: "  trimmed msg  \n" }],
        [({ args }: { args: string[] }) => args[0] === "ls-files", { stdout: "" }],
      ],
      "/repo",
    );
    const resTrim = await collectStagedDiff("/repo", { host: trimErr.host, env: cleanAffectedEnv() });
    expect(resTrim).toEqual({ ok: false, error: "cannot read staged diff: trimmed msg" });

    const emptyErr = responderHost(
      [
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "main\n" }],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${sha}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { status: 128, stderr: "" }],
        [({ args }: { args: string[] }) => args[0] === "ls-files", { stdout: "" }],
      ],
      "/repo",
    );
    const resEmpty = await collectStagedDiff("/repo", { host: emptyErr.host, env: cleanAffectedEnv() });
    expect(resEmpty).toEqual({ ok: false, error: "cannot read staged diff: git exit 128" });
  });

  const shaB = "b".repeat(40);
  const shaH = "c".repeat(40);
  const shaOrigin = "9".repeat(40);

  function makeBranchHost(opts: { branchOut?: string; mergeBaseOut?: string } = {}) {
    return responderHost(
      [
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("HEAD^{commit}"),
          { stdout: `${shaH}\n` },
        ],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${shaOrigin}\n` }],
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: opts.branchOut ?? "" }],
        [({ args }: { args: string[] }) => args[0] === "merge-base", { stdout: opts.mergeBaseOut ?? `${shaOrigin}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "" }],
        [({ args }: { args: string[] }) => args[0] === "ls-tree", { stdout: `100644 blob ${shaB}\ta.ts\0` }],
      ],
      "/repo",
    );
  }

  function writeValidPullRequestEvent(): { eventDir: string; validEvent: string } {
    const eventDir = mkdtempSync(join(tmpdir(), "superman-ev-"));
    dirs.push(eventDir);
    const validEvent = join(eventDir, "valid.json");
    writeFileSync(
      validEvent,
      JSON.stringify({ pull_request: { head: { sha: shaH, ref: "ticket/from-ev" }, base: { sha: shaB } } }),
    );
    return { eventDir, validEvent };
  }

  test("collectBranchDiff returns ok false when git rev-parse HEAD fails", async () => {
    const noHead = responderHost([[() => true, { status: 128, stderr: "bad HEAD" }]], "/repo");
    const headErr = await collectBranchDiff({
      root: "/repo",
      baseBranch: "main",
      target: { host: noHead.host, env: cleanAffectedEnv() },
    });
    expect(headErr).toEqual({ ok: false, error: "cannot resolve HEAD: bad HEAD" });
  });

  test("collectBranchDiff reads baseSha, headSha, and headRef from valid 40-hex and 64-hex pull_request event payloads", async () => {
    const { eventDir, validEvent } = writeValidPullRequestEvent();
    const hValid = makeBranchHost();
    const prFromEvent = await collectBranchDiff({
      root: "/repo",
      baseBranch: "main",
      target: {
        host: hValid.host,
        env: cleanAffectedEnv({ GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: validEvent }),
      },
    });
    expect(prFromEvent.ok).toBe(true);
    if (prFromEvent.ok) {
      expect(prFromEvent.diff.base).toBe(shaB);
      expect(prFromEvent.diff.head).toBe(shaH);
      expect(prFromEvent.diff.branch).toBe("ticket/from-ev");
      expect(prFromEvent.diff.staged).toBe(false);
      expect(hValid.calls.filter((c: { args: string[] }) => c.args[0] === "ls-tree")).toHaveLength(2);
    }

    const sha64Head = "d".repeat(64);
    const sha64Base = "e".repeat(64);
    const sha64Event = join(eventDir, "sha64.json");
    writeFileSync(
      sha64Event,
      JSON.stringify({ pull_request: { head: { sha: sha64Head, ref: "ticket/sha256" }, base: { sha: sha64Base } } }),
    );
    const sha64Res = await collectBranchDiff({
      root: "/repo",
      baseBranch: "main",
      target: {
        host: makeBranchHost().host,
        env: cleanAffectedEnv({ GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: sha64Event }),
      },
    });
    expect(sha64Res.ok).toBe(true);
    if (sha64Res.ok) {
      expect(sha64Res.diff.head).toBe(sha64Head);
      expect(sha64Res.diff.base).toBe(sha64Base);
    }
  });

  test("collectBranchDiff falls back to origin/main, HEAD, and the checked-out branch on a malformed pull_request event payload", async () => {
    const { eventDir } = writeValidPullRequestEvent();
    for (const payload of [
      "null",
      "{}",
      JSON.stringify({ pull_request: {} }),
      JSON.stringify({ pull_request: { head: { sha: "short", ref: "" }, base: { sha: "short" } } }),
      JSON.stringify({ pull_request: { head: { sha: `x${shaB}` }, base: { sha: `${shaB}x` } } }),
      JSON.stringify({ pull_request: { head: { sha: "a" }, base: { sha: "b" } } }),
      JSON.stringify({ pull_request: { head: { sha: "z".repeat(64) }, base: { sha: "g".repeat(64) } } }),
    ]) {
      const p = join(eventDir, `bad-${payload.length}.json`);
      writeFileSync(p, payload);
      const r = await collectBranchDiff({
        root: "/repo",
        baseBranch: "main",
        target: {
          host: makeBranchHost({ branchOut: "local-branch\n" }).host,
          env: cleanAffectedEnv({
            GITHUB_EVENT_NAME: "pull_request",
            GITHUB_EVENT_PATH: p,
            GITHUB_REF_NAME: "123/merge",
          }),
        },
      });
      expect(r.ok).toBe(true);
      if (r.ok) {
        expect(r.diff.base).toBe(shaOrigin);
        expect(r.diff.head).toBe(shaH);
        expect(r.diff.branch).toBe("local-branch");
      }
    }
  });

  test("collectBranchDiff ignores a pull_request payload on a push event and GITHUB_REF_NAME 123/merge on a detached pull_request checkout", async () => {
    const { validEvent } = writeValidPullRequestEvent();
    const pushWithPrFile = await collectBranchDiff({
      root: "/repo",
      baseBranch: "main",
      target: {
        host: makeBranchHost({ branchOut: "ticket/other\n" }).host,
        env: cleanAffectedEnv({ GITHUB_EVENT_NAME: "push", GITHUB_EVENT_PATH: validEvent }),
      },
    });
    expect(pushWithPrFile.ok).toBe(true);
    if (pushWithPrFile.ok) {
      expect(pushWithPrFile.diff.branch).toBe("ticket/other");
      expect(pushWithPrFile.diff.baseBranchPush).toBe(false);
    }

    const detachedPr = await collectBranchDiff({
      root: "/repo",
      baseBranch: "main",
      target: {
        host: makeBranchHost({ branchOut: "" }).host,
        env: cleanAffectedEnv({ GITHUB_EVENT_NAME: "pull_request", GITHUB_REF_NAME: "123/merge" }),
      },
    });
    expect(detachedPr.ok).toBe(true);
    if (detachedPr.ok) expect(detachedPr.diff.branch).toBe("");
  });

  test("collectBranchDiff prefers the requested branch over the event and env branches, HEAD_REF over GITHUB_HEAD_REF, and GITHUB_HEAD_REF over a detached HEAD", async () => {
    const { validEvent } = writeValidPullRequestEvent();
    const fromReqBranch = await collectBranchDiff({
      root: "/repo",
      branch: "req-br",
      baseBranch: "main",
      target: {
        host: makeBranchHost().host,
        env: cleanAffectedEnv({
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: validEvent,
          HEAD_REF: "env-head",
          GITHUB_HEAD_REF: "gh-head",
        }),
      },
    });
    expect(fromReqBranch.ok && fromReqBranch.diff.branch).toBe("req-br");

    const fromHeadRef = await collectBranchDiff({
      root: "/repo",
      baseBranch: "main",
      target: {
        host: makeBranchHost().host,
        env: cleanAffectedEnv({ HEAD_REF: "env-head", GITHUB_HEAD_REF: "gh-head" }),
      },
    });
    expect(fromHeadRef.ok && fromHeadRef.diff.branch).toBe("env-head");

    const fromGhHead = await collectBranchDiff({
      root: "/repo",
      baseBranch: "main",
      target: {
        host: makeBranchHost().host,
        env: cleanAffectedEnv({ GITHUB_HEAD_REF: "gh-head" }),
      },
    });
    expect(fromGhHead.ok && fromGhHead.diff.branch).toBe("gh-head");
  });

  test("collectBranchDiff reports a whitespace-only merge-base as missing and does not count a workflow_dispatch on main as a base-branch push", async () => {
    const dispatchMain = await collectBranchDiff({
      root: "/repo",
      baseBranch: "main",
      target: {
        host: makeBranchHost({ branchOut: "main\n", mergeBaseOut: "   \n" }).host,
        env: cleanAffectedEnv({ GITHUB_EVENT_NAME: "workflow_dispatch" }),
      },
    });
    expect(dispatchMain.ok).toBe(true);
    if (dispatchMain.ok) {
      expect(dispatchMain.diff.baseBranchPush).toBe(false);
      expect(dispatchMain.diff.shallowReason).toContain("missing merge-base");
    }
  });

  test("collectBranchDiff resolves main on a detached push only from refs/heads or GITHUB_REF_TYPE branch so that a tag named main is no base-branch push", async () => {
    const tagSpoofCases: readonly {
      label: string;
      env: Record<string, string | undefined>;
      expectedBranch: string;
      expectedBaseBranchPush: boolean;
    }[] = [
      {
        label: "refs/tags/main with GITHUB_REF_NAME=main and GITHUB_REF_TYPE=tag",
        env: {
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF: "refs/tags/main",
          GITHUB_REF_NAME: "main",
          GITHUB_REF_TYPE: "tag",
        },
        expectedBranch: "",
        expectedBaseBranchPush: false,
      },
      {
        label: "refs/tags/main with GITHUB_REF_NAME=main without GITHUB_REF_TYPE",
        env: { GITHUB_EVENT_NAME: "push", GITHUB_REF: "refs/tags/main", GITHUB_REF_NAME: "main" },
        expectedBranch: "",
        expectedBaseBranchPush: false,
      },
      {
        label: "empty GITHUB_REF with GITHUB_REF_NAME=main and GITHUB_REF_TYPE=tag",
        env: { GITHUB_EVENT_NAME: "push", GITHUB_REF: "", GITHUB_REF_NAME: "main", GITHUB_REF_TYPE: "tag" },
        expectedBranch: "",
        expectedBaseBranchPush: false,
      },
      {
        label: "empty GITHUB_REF with GITHUB_REF_NAME=main and unset GITHUB_REF_TYPE",
        env: { GITHUB_EVENT_NAME: "push", GITHUB_REF: "", GITHUB_REF_NAME: "main" },
        expectedBranch: "",
        expectedBaseBranchPush: false,
      },
      {
        label: "empty GITHUB_REF with GITHUB_REF_NAME=main and non-branch GITHUB_REF_TYPE",
        env: { GITHUB_EVENT_NAME: "push", GITHUB_REF: "", GITHUB_REF_NAME: "main", GITHUB_REF_TYPE: "other" },
        expectedBranch: "",
        expectedBaseBranchPush: false,
      },
      {
        label: "workflow_dispatch ignores GITHUB_REF=refs/heads/main on detached HEAD (aligned with gateRunner)",
        env: {
          GITHUB_EVENT_NAME: "workflow_dispatch",
          GITHUB_REF: "refs/heads/main",
          GITHUB_REF_NAME: "main",
          GITHUB_REF_TYPE: "branch",
        },
        expectedBranch: "",
        expectedBaseBranchPush: false,
      },
      {
        label: "empty GITHUB_REF with GITHUB_REF_NAME=main and GITHUB_REF_TYPE=branch",
        env: { GITHUB_EVENT_NAME: "push", GITHUB_REF: "", GITHUB_REF_NAME: "main", GITHUB_REF_TYPE: "branch" },
        expectedBranch: "main",
        expectedBaseBranchPush: true,
      },
      {
        label: "empty GITHUB_REF with omitted GITHUB_REF_NAME and GITHUB_REF_TYPE=branch",
        env: { GITHUB_EVENT_NAME: "push", GITHUB_REF: "", GITHUB_REF_TYPE: "branch" },
        expectedBranch: "",
        expectedBaseBranchPush: false,
      },
      {
        label: "refs/heads/main takes precedence over mismatched GITHUB_REF_NAME",
        env: {
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF: "refs/heads/main",
          GITHUB_REF_NAME: "other",
          GITHUB_REF_TYPE: "branch",
        },
        expectedBranch: "main",
        expectedBaseBranchPush: true,
      },
    ];
    for (const tc of tagSpoofCases) {
      const res = await collectBranchDiff({
        root: "/repo",
        baseBranch: "main",
        target: { host: makeBranchHost({ branchOut: "" }).host, env: cleanAffectedEnv(tc.env) },
      });
      expect(res.ok, tc.label).toBe(true);
      if (res.ok) {
        expect(res.diff.branch, tc.label).toBe(tc.expectedBranch);
        expect(res.diff.baseBranchPush, tc.label).toBe(tc.expectedBaseBranchPush);
      }
    }
  });
});

describe("affected/providers glob, projects, links, and provider resolution", () => {
  test("expandChangedPaths tags changed and deleted files and splits a rename into renamed-from and renamed-to", () => {
    expect(
      expandChangedPaths([
        { path: "a.ts", status: "M" },
        { path: "b.ts", status: "D" },
        { path: "new.ts", oldPath: "old.ts", status: "R" },
      ]),
    ).toEqual([
      { path: "a.ts", tag: "changed" },
      { path: "b.ts", tag: "deleted" },
      { path: "old.ts", tag: "renamed-from" },
      { path: "new.ts", tag: "renamed-to" },
    ]);
  });

  test("resolveProviders lists every built-in provider without config.affected", () => {
    expect(resolveProviders(makeConfig()).map((p: { id: string }) => p.id)).toEqual([
      "moon",
      "nx",
      "turbo",
      "csharp",
      "elixir",
      "haskell",
      "python",
      "rust",
      "ts",
      "glob",
    ]);
  });

  test("glob provider selects nothing without config.affected, stays undetected with empty globs and links, and is detected with a link alone", async () => {
    const emptyCfg = makeConfig();
    const globP = resolveProviders(emptyCfg).find((p: { id: string }) => p.id === "glob");
    expect(globP?.id).toBe("glob");
    expect(await globP?.detect(makeRepoCtx(emptyCfg, [], []))).toBe(false);
    const emptyGlobOut = await globP?.affected({
      changed: [{ path: "a.ts", status: "M" }],
      base: "1".repeat(40),
      head: "2".repeat(40),
      repo: makeRepoCtx(emptyCfg, [], []),
    });
    expect(emptyGlobOut?.targets).toEqual([]);
    expect(emptyGlobOut?.claimed).toEqual([]);
    expect(
      await globP?.detect(
        makeRepoCtx(
          makeConfig({
            enabled: true,
            providers: ["glob"],
            typecheck: { mode: "verified-projects" },
            globs: [],
            links: [],
          }),
          [],
          [],
        ),
      ),
    ).toBe(false);
    expect(
      await globP?.detect(
        makeRepoCtx(
          makeConfig({
            enabled: true,
            providers: ["glob"],
            typecheck: { mode: "verified-projects" },
            links: [{ from: "x/**", to: ["y"] }],
          }),
          [],
          [],
        ),
      ),
    ).toBe(true);
  });

  test("glob provider sorts targets, files, assets, and nonImportInputs, resolves a bare link target, skips an unmatched link, and gives a cli-process target only non-test source", async () => {
    const globP = resolveProviders(makeConfig()).find((p: { id: string }) => p.id === "glob");
    const richCfg = makeConfig(
      {
        enabled: true,
        providers: ["glob"],
        typecheck: { mode: "verified-projects" },
        links: [
          { from: "linked/**", to: ["alpha", "ext:other"] },
          { from: "never-matches/**", to: ["ext:never"] },
        ],
        globs: [
          {
            match: "apps/z/**",
            target: "custom:z",
            runtimeAssets: ["assets/**"],
            nonImportInputs: ["inputs/**"],
          },
          {
            match: "apps/a/**",
            target: "alpha",
            test: ["pnpm", "exec", "vitest", "run", "apps/a"],
          },
          {
            match: "test/cli.test.ts",
            target: "cli",
            kind: "cli-process",
            test: ["pnpm", "exec", "vitest", "run", "test/cli.test.ts"],
          },
        ],
      },
      { tests: ["**/*.test.ts"], testSupport: ["src/support/**"] },
    );
    const out = await globP?.affected({
      changed: [
        { path: "apps/z/z.ts", status: "M" },
        { path: "apps/z/a.ts", status: "M" },
        { path: "linked/file.txt", status: "M" },
        { path: "src/foo.test.ts", status: "M" },
        { path: "src/support/helper.ts", status: "M" },
        { path: "src/real.ts", status: "M" },
      ],
      base: "1".repeat(40),
      head: "2".repeat(40),
      repo: makeRepoCtx(
        richCfg,
        ["assets/b.md", "assets/a.md", "inputs/b.json", "inputs/a.json"],
        ["apps/z/z.ts", "apps/z/a.ts", "apps/a/k.ts", "test/cli.test.ts"],
      ),
    });
    expect(out?.claimed).toEqual(["apps/z/a.ts", "apps/z/z.ts", "linked/file.txt", "src/real.ts"]);
    expect(out?.targets.map((t: { id: string }) => t.id)).toEqual(["custom:z", "ext:other", "glob:alpha", "glob:cli"]);
    expect(out?.targets[0]?.files).toEqual([
      "apps/z/a.ts",
      "apps/z/z.ts",
      "assets/a.md",
      "assets/b.md",
      "inputs/a.json",
      "inputs/b.json",
    ]);
    expect(out?.targets[0]?.runtimeAssets).toEqual(["assets/a.md", "assets/b.md"]);
    expect(out?.targets[0]?.nonImportInputs).toEqual(["inputs/a.json", "inputs/b.json"]);
    expect(out?.targets[0]?.reasons).toEqual([
      "apps/z/a.ts → custom:z (glob: apps/z/**)",
      "apps/z/z.ts → custom:z (glob: apps/z/**)",
    ]);
    expect(out?.targets[1]?.files).toEqual(["linked/file.txt"]);
    expect(out?.targets[1]?.nonImportInputs).toEqual(["linked/file.txt"]);
    expect(out?.targets[1]?.reasons).toEqual(["linked/file.txt → ext:other (link: linked/**)"]);
    expect(out?.targets[2]?.runtimeAssets).toBeUndefined();
    expect(out?.targets[2]?.files).toEqual(["apps/a/k.ts", "linked/file.txt"]);
    expect(out?.targets[2]?.nonImportInputs).toEqual(["linked/file.txt"]);
    expect(out?.targets[3]?.files).toEqual(["src/real.ts", "test/cli.test.ts"]);
    expect(out?.targets[3]?.nonImportInputs).toBeUndefined();
  });

  test("glob provider seeds cli-process targets with unchanged default and explicit sourceDependencies so target identities reflect full source inputs", async () => {
    const cliProcessCfg = makeConfig(
      {
        enabled: true,
        providers: ["glob"],
        typecheck: { mode: "verified-projects" },
        links: [{ from: "skills/ship/**", to: ["cli-linked"] }],
        globs: [
          {
            match: "test/cli.default.test.ts",
            target: "cli-default",
            kind: "cli-process",
            sourceDependencies: [],
            test: ["pnpm", "exec", "vitest", "run", "test/cli.default.test.ts"],
          },
          {
            match: "test/cli.narrow.test.ts",
            target: "cli-narrow",
            kind: "cli-process",
            sourceDependencies: ["src/cli.ts", "src/affected/**"],
            test: ["pnpm", "exec", "vitest", "run", "test/cli.narrow.test.ts"],
          },
          {
            match: "test/cli.linked.test.ts",
            target: "cli-linked",
            kind: "cli-process",
            test: ["pnpm", "exec", "vitest", "run", "test/cli.linked.test.ts"],
          },
          {
            match: "apps/ord/**",
            target: "ordinary-with-deps",
            kind: "ordinary",
            sourceDependencies: ["src/affected/**"],
            test: ["pnpm", "exec", "vitest", "run", "apps/ord"],
          },
        ],
      },
      { tests: ["**/*.test.ts"], testSupport: ["src/support/**"] },
    );
    const cliProcessBaseFiles = [
      "src/cli.ts",
      "src/affected/model.ts",
      "src/unchanged.ts",
      "src/foo.test.ts",
      "src/support/helper.ts",
      "apps/ord/a.ts",
      "skills/ship/SKILL.md",
      "test/cli.default.test.ts",
      "test/cli.narrow.test.ts",
      "test/cli.linked.test.ts",
    ];
    const cliProcessModel1 = await evaluateChangeModel({
      root: "/repo",
      config: cliProcessCfg,
      diff: makeDiff({
        changedFiles: [
          { path: "src/cli.ts", status: "M" },
          { path: "apps/ord/a.ts", status: "M" },
          { path: "skills/ship/SKILL.md", status: "M" },
        ],
        baseFiles: cliProcessBaseFiles,
        candidateFiles: cliProcessBaseFiles,
        evaluatedFiles: cliProcessBaseFiles,
      }),
    });
    const byId = (targets: readonly AffectedTarget[]): Map<string, AffectedTarget> =>
      new Map(targets.map((target) => [target.id, target]));
    const cliProcessById = byId(cliProcessModel1.targets);
    expect(cliProcessById.get("glob:cli-default")?.files).toEqual([
      "src/affected/model.ts",
      "src/cli.ts",
      "src/unchanged.ts",
      "test/cli.default.test.ts",
    ]);
    expect(cliProcessById.get("glob:cli-narrow")?.files).toEqual([
      "src/affected/model.ts",
      "src/cli.ts",
      "test/cli.narrow.test.ts",
    ]);
    expect(cliProcessById.get("glob:cli-linked")?.files).toEqual([
      "skills/ship/SKILL.md",
      "src/affected/model.ts",
      "src/cli.ts",
      "src/unchanged.ts",
      "test/cli.linked.test.ts",
    ]);
    expect(cliProcessById.get("glob:ordinary-with-deps")?.files).toEqual(["apps/ord/a.ts"]);

    const cliProcessWithExtra = [...cliProcessBaseFiles, "src/affected/extra.ts"];
    const cliProcessModel2 = await evaluateChangeModel({
      root: "/repo",
      config: cliProcessCfg,
      diff: makeDiff({
        changedFiles: [{ path: "src/cli.ts", status: "M" }],
        baseFiles: cliProcessWithExtra,
        candidateFiles: cliProcessWithExtra,
        evaluatedFiles: cliProcessWithExtra,
      }),
    });
    const cliProcessById2 = byId(cliProcessModel2.targets);
    expect(cliProcessById2.get("glob:cli-narrow")?.identities.test).not.toBe(
      cliProcessById.get("glob:cli-narrow")?.identities.test,
    );
    expect(cliProcessById2.get("glob:cli-default")?.identities.test).not.toBe(
      cliProcessById.get("glob:cli-default")?.identities.test,
    );
  });

  function makeCyclicProjectsConfig(): SupermanConfig {
    const cfg = makeConfig({
      enabled: true,
      providers: ["glob", "glob"],
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "a-app",
            root: "apps/a",
            match: ["apps/a/**"],
            references: ["mid-b", "mid-a"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "apps/a/tsconfig.json"],
          },
          {
            id: "mid-b",
            root: "pkgs/b",
            match: ["pkgs/b/**"],
            references: ["z-core"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "pkgs/b/tsconfig.json"],
          },
          {
            id: "mid-a",
            root: "pkgs/a",
            match: ["pkgs/a/**"],
            references: ["z-core"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "pkgs/a/tsconfig.json"],
          },
          {
            id: "z-core",
            root: "pkgs/core",
            match: ["pkgs/core/**"],
            references: ["a-app"],
            inputs: ["shared/**"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "pkgs/core/tsconfig.json"],
          },
        ],
      },
      globs: [],
    });
    (cfg.gates as { typecheck: unknown }).typecheck = ["apps/a", "pkgs/b", "pkgs/a", "pkgs/core"].map((dir) => [
      "pnpm",
      "exec",
      "tsrs",
      "--noEmit",
      "-p",
      `${dir}/tsconfig.json`,
    ]);
    return cfg;
  }

  test("resolveProviders deduplicates explicit providers, adds projects only when configured, and sorts auto providers by id between the monorepo tools and glob", () => {
    const cfg = makeCyclicProjectsConfig();
    const extraZ: AffectedProvider = {
      id: "zeta",
      async detect() {
        return false;
      },
      async affected() {
        return {
          targets: [],
          claimed: [],
          precision: "file",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "n/a" },
        };
      },
    };
    const extraA: AffectedProvider = { ...extraZ, id: "alpha" };

    const explicitResolved = resolveProviders(cfg, [extraZ, extraA]);
    expect(explicitResolved.map((p: { id: string }) => p.id)).toEqual(["glob", "zeta", "alpha", "projects"]);
    const noProjectsAuto = makeConfig({
      enabled: true,
      providers: "auto",
      typecheck: { mode: "verified-projects", projects: [] },
    });
    expect(resolveProviders(noProjectsAuto).map((p: { id: string }) => p.id)).toEqual([
      "moon",
      "nx",
      "turbo",
      "csharp",
      "elixir",
      "haskell",
      "python",
      "rust",
      "ts",
      "glob",
    ]);
    const noProjectsExplicit = makeConfig({
      enabled: true,
      providers: ["glob"],
      typecheck: { mode: "verified-projects", projects: [] },
    });
    expect(resolveProviders(noProjectsExplicit).map((p: { id: string }) => p.id)).toEqual(["glob"]);

    const autoCfg = makeConfig({
      enabled: true,
      providers: "auto",
      typecheck: {
        mode: "verified-projects",
        projects: [{ id: "core", root: "pkgs/core", match: ["pkgs/core/**"], command: ["tsrs"] }],
      },
    });
    expect(resolveProviders(autoCfg, [extraZ, extraA]).map((p: { id: string }) => p.id)).toEqual([
      "moon",
      "nx",
      "turbo",
      "alpha",
      "csharp",
      "elixir",
      "haskell",
      "projects",
      "python",
      "rust",
      "ts",
      "zeta",
      "glob",
    ]);
  });

  test("projects provider is detected only with configured typecheck.projects and selects nothing without config.affected", async () => {
    const cfg = makeCyclicProjectsConfig();
    const noProjectsAuto = makeConfig({
      enabled: true,
      providers: "auto",
      typecheck: { mode: "verified-projects", projects: [] },
    });
    const projectsP = resolveProviders(cfg).find((p: { id: string }) => p.id === "projects") as AffectedProvider;
    expect(projectsP.version).toBe(`superman ${RELEASE_VERSION}`);
    expect(await projectsP.detect(makeRepoCtx(makeConfig(), [], []))).toBe(false);
    expect(
      await projectsP.detect(
        makeRepoCtx(makeConfig({ enabled: true, providers: "auto", typecheck: { mode: "verified-projects" } }), [], []),
      ),
    ).toBe(false);
    expect(await projectsP.detect(makeRepoCtx(noProjectsAuto, [], []))).toBe(false);
    expect(await projectsP.detect(makeRepoCtx(cfg, [], []))).toBe(true);
    const emptyProjOut = await projectsP.affected({
      changed: [{ path: "a.ts", status: "M" }],
      base: "1".repeat(40),
      head: "2".repeat(40),
      repo: makeRepoCtx(makeConfig(), [], []),
    });
    expect(emptyProjOut.targets).toEqual([]);
  });

  test("projects provider declines a narrowed typecheck for a changed project in a cyclic diamond of references", async () => {
    const cfg = makeCyclicProjectsConfig();
    const projectsP = resolveProviders(cfg).find((p: { id: string }) => p.id === "projects") as AffectedProvider;
    const out = await projectsP.affected({
      changed: [
        { path: "pkgs/core/b.ts", status: "M" },
        { path: "pkgs/core/a.ts", status: "M" },
      ],
      base: "1".repeat(40),
      head: "2".repeat(40),
      repo: makeRepoCtx(
        cfg,
        ["shared/z.d.ts", "shared/a.d.ts", "pkgs/core/b.ts", "pkgs/core/a.ts"],
        ["pkgs/core/b.ts", "pkgs/core/a.ts", "apps/a/index.ts"],
        {
          "apps/a/tsconfig.json":
            '{"compilerOptions":{"composite":true},"references":[{"path":"../../pkgs/b"},{"path":"../../pkgs/a"}]}\n',
          "pkgs/b/tsconfig.json": '{"compilerOptions":{"composite":true},"references":[{"path":"../core"}]}\n',
          "pkgs/a/tsconfig.json": '{"compilerOptions":{"composite":true},"references":[{"path":"../core"}]}\n',
          "pkgs/core/tsconfig.json": '{"compilerOptions":{"composite":true},"references":[{"path":"../../apps/a"}]}\n',
        },
      ),
    });
    expect(out.claimed).toEqual([]);
    expect(out.targets).toEqual([]);
    expect(out.typecheckGraph).toEqual({
      status: "unavailable",
      reason: "changed compiler project z-core references a-app, so only the full typecheck compiles that edge",
    });
  });

  test("projects provider narrows independent projects with sorted targets, inputs, files, and reasons", async () => {
    const independentCfg = makeConfig({
      enabled: true,
      providers: ["glob"],
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "z-core",
            root: "pkgs/core",
            match: ["pkgs/core/**"],
            inputs: ["shared/**"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "pkgs/core/tsconfig.json"],
          },
          {
            id: "mid-b",
            root: "pkgs/b",
            match: ["pkgs/b/**"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "pkgs/b/tsconfig.json"],
          },
        ],
      },
      globs: [],
    });
    (independentCfg.gates as { typecheck: unknown }).typecheck = ["pkgs/core", "pkgs/b"].map((dir) => [
      "pnpm",
      "exec",
      "tsrs",
      "--noEmit",
      "-p",
      `${dir}/tsconfig.json`,
    ]);
    const projectsP = resolveProviders(independentCfg).find(
      (p: { id: string }) => p.id === "projects",
    ) as AffectedProvider;
    const independentOut = await projectsP.affected({
      changed: [
        { path: "pkgs/core/b.ts", status: "M" },
        { path: "pkgs/core/a.ts", status: "M" },
        { path: "pkgs/b/x.ts", status: "M" },
      ],
      base: "1".repeat(40),
      head: "2".repeat(40),
      repo: makeRepoCtx(
        independentCfg,
        ["shared/z.d.ts", "shared/a.d.ts", "pkgs/core/b.ts", "pkgs/core/a.ts", "pkgs/b/x.ts"],
        ["pkgs/core/b.ts", "pkgs/core/a.ts", "pkgs/b/x.ts"],
        {
          "pkgs/b/tsconfig.json": '{"compilerOptions":{"composite":true}}\n',
          "pkgs/core/tsconfig.json": '{"compilerOptions":{"composite":true}}\n',
        },
      ),
    });
    expect(independentOut.claimed).toEqual(["pkgs/b/x.ts", "pkgs/core/a.ts", "pkgs/core/b.ts"]);
    expect(independentOut.targets.map((t: { id: string }) => t.id)).toEqual(["projects:mid-b", "projects:z-core"]);
    expect(independentOut.targets[0]?.nonImportInputs).toBeUndefined();
    expect(independentOut.targets[1]?.nonImportInputs).toEqual(["shared/a.d.ts", "shared/z.d.ts"]);
    expect(independentOut.targets[1]?.files).toEqual([
      "pkgs/core/a.ts",
      "pkgs/core/b.ts",
      "shared/a.d.ts",
      "shared/z.d.ts",
    ]);
    expect(independentOut.targets[1]?.reasons).toEqual([
      "pkgs/core/a.ts → projects:z-core (compiler-project)",
      "pkgs/core/b.ts → projects:z-core (compiler-project)",
    ]);
  });
});

describe("affected/model bootstrap parsing, ownership merge, safety ledger, and fallbacks", () => {
  const baseModelCfg = makeConfig({
    enabled: true,
    providers: ["glob"],
    typecheck: { mode: "verified-projects" },
    ignore: ["docs/**"],
    globs: [],
  });
  const verifiedProviderWithoutClaims: AffectedProvider = {
    id: "empty-v",
    async detect() {
      return true;
    },
    async affected() {
      return {
        targets: [],
        claimed: [],
        precision: "project",
        confidence: "exact",
        typecheckGraph: { status: "verified", reason: "ok" },
      };
    },
  };

  test("evaluateChangeModel filters and sorts valid bootstrap critical cases from partial or malformed bootstrap.json", async () => {
    for (const raw of [
      undefined,
      "null",
      "{}",
      JSON.stringify({ quality: {} }),
      JSON.stringify({ quality: { mutation: { critical: 42 } } }),
    ]) {
      const m = await evaluateChangeModel({
        root: "/repo",
        config: baseModelCfg,
        diff: makeDiff({ readContent: async () => raw }),
      });
      expect(m.criticalAcceptance.cases).toEqual([]);
    }
    const mixedBootstrap = JSON.stringify({
      quality: {
        mutation: {
          critical: [
            null,
            { module: "m", case: "c", runner: "vitest" },
            { id: "1", case: "c", runner: "vitest" },
            { id: "1", module: "m", runner: "vitest" },
            { id: "1", module: "m", case: "c", runner: "jest" },
            { id: "z-case", module: "m2", case: "c2", runner: "node-test" },
            { id: "a-case", module: "m1", case: "c1", runner: "vitest" },
          ],
        },
      },
    });
    const critModel = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff({
        readContent: async (p: string) => (p === ".superman/ci/bootstrap.json" ? mixedBootstrap : undefined),
      }),
    });
    expect(critModel.criticalAcceptance.cases.map((c: { id: string }) => c.id)).toEqual(["a-case", "z-case"]);
  });

  test("evaluateChangeModel stays affected for a heuristic provider with conservativeCoverage, keeps its version, sorts its targets and their inputs, and explains a blank typecheck graph reason", async () => {
    const heuristicSafe: AffectedProvider = {
      id: "heur-safe",
      version: "9.9.9",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            {
              id: "t-z",
              files: ["b.ts", "a.ts"],
              commands: { test: ["vitest", "z"] },
              reasons: ["r2", "r1"],
              runtimeAssets: ["docs/r2.md", "docs/r1.md"],
              nonImportInputs: ["docs/n2.md", "docs/n1.md"],
            },
            {
              id: "t-a",
              files: ["a.ts"],
              commands: { test: ["vitest", "a"] },
              reasons: ["ra"],
            },
          ],
          claimed: ["a.ts", "b.ts", "docs/r1.md", "docs/n1.md"],
          precision: "file",
          confidence: "heuristic",
          conservativeCoverage: true,
          typecheckGraph: { status: "unavailable", reason: "   " },
        };
      },
    };
    const heurModel = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff({
        changedFiles: [
          { path: "docs/r1.md", status: "M" },
          { path: "docs/n1.md", status: "M" },
        ],
      }),
      providers: [heuristicSafe],
    });
    expect(heurModel.mode).toBe("affected");
    expect(heurModel.providers[0]?.version).toBe("9.9.9");
    expect(heurModel.targets.map((t: { id: string }) => t.id)).toEqual(["heur-safe:t-a", "heur-safe:t-z"]);
    expect(heurModel.targets[0]?.kind).toBe("ordinary");
    expect(heurModel.targets[0]?.runtimeAssets).toBeUndefined();
    expect(heurModel.targets[0]?.nonImportInputs).toBeUndefined();
    expect(heurModel.targets[1]?.files).toEqual([
      "a.ts",
      "b.ts",
      "docs/n1.md",
      "docs/n2.md",
      "docs/r1.md",
      "docs/r2.md",
    ]);
    expect(heurModel.targets[1]?.reasons).toEqual(["r1", "r2"]);
    expect(heurModel.targets[1]?.runtimeAssets).toEqual(["docs/r1.md", "docs/r2.md"]);
    expect(heurModel.targets[1]?.nonImportInputs).toEqual(["docs/n1.md", "docs/n2.md"]);
    expect(heurModel.typecheckFallback?.reason).toContain("did not supply a verified typecheck graph");
  });

  test("evaluateChangeModel gives different provider ids a different modelHash", async () => {
    const docsModel = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff({ changedFiles: [{ path: "docs/note.md", status: "M" }] }),
      providers: [verifiedProviderWithoutClaims],
    });
    const docsModelOther = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff({ changedFiles: [{ path: "docs/note.md", status: "M" }] }),
      providers: [{ ...verifiedProviderWithoutClaims, id: "other-v" }],
    });
    expect(docsModel.modelHash).not.toBe(docsModelOther.modelHash);
  });

  test("evaluateChangeModel takes no typecheck fallback reason from a verified provider without claims, alone or beside an unverified glob provider", async () => {
    const docsModel = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff({ changedFiles: [{ path: "docs/note.md", status: "M" }] }),
      providers: [verifiedProviderWithoutClaims],
    });
    expect(docsModel.mode).toBe("affected");
    expect(docsModel.typecheckFallback).toBeNull();

    const emptyPlusUnavail = await evaluateChangeModel({
      root: "/repo",
      config: makeConfig({
        enabled: true,
        providers: ["glob"],
        typecheck: { mode: "verified-projects" },
        globs: [{ match: "apps/**", target: "apps", test: ["vitest"] }],
      }),
      diff: makeDiff({ changedFiles: [{ path: "apps/a/index.ts", status: "M" }] }),
      providers: [verifiedProviderWithoutClaims],
    });
    expect(emptyPlusUnavail.typecheckFallback?.reason).toBe(
      "glob provider does not supply a verified compiler project graph",
    );
  });

  test("evaluateChangeModel does not ignore a changed docs file that a target declares as a runtimeAsset or a nonImportInput", async () => {
    const onlyRtAsset: AffectedProvider = {
      id: "rt-only",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            { id: "t", files: [], runtimeAssets: ["docs/r.md"], commands: { test: ["vitest"] }, reasons: ["r"] },
          ],
          claimed: ["docs/r.md"],
          precision: "file",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "no tc" },
        };
      },
    };
    const onlyNiAsset: AffectedProvider = {
      id: "ni-only",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            { id: "t", files: [], nonImportInputs: ["docs/n.md"], commands: { test: ["vitest"] }, reasons: ["r"] },
          ],
          claimed: ["docs/n.md"],
          precision: "file",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "no tc" },
        };
      },
    };
    const rtAssetModel = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff({ changedFiles: [{ path: "docs/r.md", status: "M" }] }),
      providers: [onlyRtAsset],
    });
    expect(rtAssetModel.typecheckFallback).not.toBeNull();
    const niAssetModel = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff({ changedFiles: [{ path: "docs/n.md", status: "M" }] }),
      providers: [onlyNiAsset],
    });
    expect(niAssetModel.typecheckFallback).not.toBeNull();
  });

  test("evaluateChangeModel names the alphabetically first claimed file outside its verified provider's targets in the typecheck fallback", async () => {
    const partialVerified: AffectedProvider = {
      id: "part-v",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [{ id: "cov", files: ["covered.ts"], commands: { typecheck: ["tsrs"] }, reasons: ["r"] }],
          claimed: ["covered.ts", "z.ts", "a.ts"],
          precision: "project",
          confidence: "exact",
          typecheckGraph: { status: "verified", reason: "ok" },
        };
      },
    };
    const partialTestPartner: AffectedProvider = {
      id: "part-tests",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            {
              id: "tests",
              files: ["z.ts", "a.ts"],
              commands: { test: ["vitest"], typecheck: ["tsrs"] },
              reasons: ["r"],
            },
          ],
          claimed: [],
          precision: "project",
          confidence: "exact",
          typecheckGraph: { status: "verified", reason: "ok" },
        };
      },
    };
    const partialModel = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff({
        changedFiles: [
          { path: "z.ts", status: "M" },
          { path: "a.ts", status: "M" },
        ],
      }),
      providers: [partialVerified, partialTestPartner],
    });
    expect(partialModel.mode).toBe("affected");
    expect(partialModel.typecheckFallback?.reason).toBe(
      "no verified compiler project graph covers a.ts; falling back to full typecheck",
    );
  });

  test("evaluateChangeModel merges provider ownership across prefixes, commands, verified typechecks, and target kinds", async () => {
    const pAlpha: AffectedProvider = {
      id: "alpha",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            { id: "beta:pref", kind: "cli-process", files: ["a.ts"], commands: { test: ["t1"] }, reasons: ["r1"] },
            { id: "alpha:keep", files: ["a.ts"], commands: { test: ["t1"] }, reasons: ["r1"] },
            { id: "shared:tc-wins", files: ["a.ts"], commands: {}, reasons: ["r1"] },
            { id: "shared:keep-tc", files: ["a.ts"], commands: { typecheck: ["tc1"] }, reasons: ["r1"] },
            { id: "shared:unver", files: ["a.ts"], commands: {}, reasons: ["r1"] },
          ],
          claimed: ["a.ts"],
          precision: "package",
          confidence: "exact",
          typecheckGraph: { status: "verified", reason: "ok" },
        };
      },
    };
    const pBeta: AffectedProvider = {
      id: "beta",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            { id: "beta:pref", kind: "ordinary", files: ["a.ts"], commands: { test: ["t2"] }, reasons: ["r2"] },
            { id: "alpha:keep", files: ["a.ts"], commands: { test: ["t2"] }, reasons: ["r2"] },
            { id: "shared:tc-wins", files: ["a.ts"], commands: { typecheck: ["tc2"] }, reasons: ["r2"] },
            { id: "shared:keep-tc", files: ["a.ts"], commands: { test: ["t2"] }, reasons: ["r2"] },
          ],
          claimed: ["a.ts"],
          precision: "package",
          confidence: "exact",
          typecheckGraph: { status: "verified", reason: "ok" },
        };
      },
    };
    const pGamma: AffectedProvider = {
      id: "gamma",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [{ id: "shared:unver", files: ["a.ts"], commands: { typecheck: ["tc-bad"] }, reasons: ["r3"] }],
          claimed: ["a.ts"],
          precision: "package",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "unverified" },
        };
      },
    };
    const mergeModel = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff({ changedFiles: [{ path: "a.ts", status: "M" }] }),
      providers: [pAlpha, pBeta, pGamma],
    });
    const byId = new Map(mergeModel.targets.map((t: { id: string; provider: string; kind: string }) => [t.id, t]));
    expect(byId.get("beta:pref")).toMatchObject({ provider: "beta", kind: "cli-process" });
    expect(byId.get("alpha:keep")).toMatchObject({ provider: "alpha" });
    expect(byId.get("shared:tc-wins")).toMatchObject({ provider: "beta" });
    expect(byId.get("shared:keep-tc")).toMatchObject({ provider: "alpha" });
    expect(byId.get("shared:unver")).toMatchObject({ provider: "alpha" });
  });

  test("evaluateChangeModel derives an omitted or blank safety ledger reason from the ledger state, keeps a custom reason, sorts cacheQuarantines, and does not count a protected path as unclaimed", async () => {
    const ledgerOmitted = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff({ changedFiles: [{ path: "biome.json", status: "M" }] }),
      safetyLedger: { state: "missing", selectionMissRate: null, cacheQuarantines: ["G6", "G2"] },
    });
    expect(ledgerOmitted.forceFull?.reason).toContain("safety ledger state is missing");
    expect(ledgerOmitted.execution.reason).toContain("cache reuse disabled while safety ledger is missing");
    expect(ledgerOmitted.safetyLedger.cacheQuarantines).toEqual(["G2", "G6"]);
    expect(ledgerOmitted.forceFull?.triggers.some((t: { group: string }) => t.group === "unclaimed")).toBe(false);

    const ledgerWhitespace = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff(),
      safetyLedger: { state: "missing", selectionMissRate: null, cacheQuarantines: [], reason: "   " },
    });
    expect(ledgerWhitespace.forceFull?.reason).toContain("safety ledger state is missing");
    expect(ledgerWhitespace.execution.reason).toContain("cache reuse disabled while safety ledger is missing");

    const ledgerCustom = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff(),
      safetyLedger: { state: "quarantined", selectionMissRate: 0.2, cacheQuarantines: [], reason: "custom reason" },
    });
    expect(ledgerCustom.forceFull?.reason).toBe("custom reason");
    expect(ledgerCustom.execution.reason).toBe("custom reason");
  });

  test("evaluateChangeModel refuses cache reuse but stays affected for a cache quarantine under a ledger that is on", async () => {
    const quarantinedAffected = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff({ changedFiles: [{ path: "docs/a.md", status: "M" }] }),
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: ["G2"] },
    });
    expect(quarantinedAffected.mode).toBe("affected");
    expect(quarantinedAffected.execution.cacheReuseAllowed).toBe(false);
    expect(quarantinedAffected.execution.uncachedFullRequired).toBe(false);
  });

  test("evaluateChangeModel reports a provider error with a blank message as unknown provider error", async () => {
    const wsErr: AffectedProvider = {
      id: "ws-err",
      async detect() {
        throw new Error("   ");
      },
      async affected() {
        throw new Error("   ");
      },
    };
    const wsModel = await evaluateChangeModel({
      root: "/repo",
      config: baseModelCfg,
      diff: makeDiff(),
      providers: [wsErr],
    });
    expect(wsModel.providers[0]?.error).toBe("unknown provider error");
  });

  test("evaluateChangeModel forces full mode on single-file and mixed typecheck-only ownership while keeping ignorable docs files exempt", async () => {
    const mixedOwnCfg = makeConfig({
      enabled: true,
      providers: "auto",
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "core",
            root: "packages/core",
            match: ["packages/core/**"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
          },
          {
            id: "app",
            root: "packages/app",
            match: ["packages/app/**"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
          },
        ],
      },
      globs: [
        {
          match: "packages/core/**",
          target: "core-tests",
          test: ["pnpm", "exec", "vitest", "run", "packages/core"],
        },
      ],
    });
    (mixedOwnCfg.gates as { typecheck: unknown }).typecheck = [
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/core/tsconfig.json"],
      ["pnpm", "exec", "tsrs", "--noEmit", "-p", "packages/app/tsconfig.json"],
    ];
    const mixedOwnTsconfigs = async (_rev: string, path: string) =>
      ({
        "packages/core/tsconfig.json": '{"compilerOptions":{"composite":true}}\n',
        "packages/app/tsconfig.json": '{"compilerOptions":{"composite":true}}\n',
      })[path];
    const twoFileMixed = await evaluateChangeModel({
      root: "/repo",
      config: mixedOwnCfg,
      diff: makeDiff({
        changedFiles: [
          { path: "packages/core/a.ts", status: "M" },
          { path: "packages/app/b.ts", status: "M" },
        ],
        baseFiles: ["packages/core/a.ts", "packages/app/b.ts"],
        candidateFiles: ["packages/core/a.ts", "packages/app/b.ts"],
        evaluatedFiles: ["packages/core/a.ts", "packages/app/b.ts"],
        readBlob: mixedOwnTsconfigs,
      }),
    });
    expect(twoFileMixed.mode).toBe("full");
    expect(twoFileMixed.forceFull?.group).toBe("unknown-ownership");
    expect(twoFileMixed.forceFull?.file).toBe("packages/app/b.ts");
    expect(twoFileMixed.forceFull?.reason).toContain("packages/app/b.ts");

    const singleTcOnly = await evaluateChangeModel({
      root: "/repo",
      config: mixedOwnCfg,
      diff: makeDiff({
        changedFiles: [{ path: "packages/app/b.ts", status: "M" }],
        baseFiles: ["packages/core/a.ts", "packages/app/b.ts"],
        candidateFiles: ["packages/core/a.ts", "packages/app/b.ts"],
        evaluatedFiles: ["packages/core/a.ts", "packages/app/b.ts"],
        readBlob: mixedOwnTsconfigs,
      }),
    });
    expect(singleTcOnly.mode).toBe("full");
    expect(singleTcOnly.forceFull?.group).toBe("unknown-ownership");
    expect(singleTcOnly.forceFull?.file).toBe("packages/app/b.ts");

    const docsInTcCfg = makeConfig({
      enabled: true,
      providers: "auto",
      ignore: ["docs/**"],
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "docs-proj",
            root: "docs",
            match: ["docs/**"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "docs/tsconfig.json"],
          },
        ],
      },
      globs: [],
    });
    const docsInTc = await evaluateChangeModel({
      root: "/repo",
      config: docsInTcCfg,
      diff: makeDiff({
        changedFiles: [{ path: "docs/readme.md", status: "M" }],
        baseFiles: ["docs/readme.md"],
        candidateFiles: ["docs/readme.md"],
        evaluatedFiles: ["docs/readme.md"],
      }),
    });
    expect(docsInTc.mode).toBe("affected");
    expect(docsInTc.forceFull).toBeNull();
  });
});

describe("affected/mutationConsumer path categories, reverse imports, and lane selection", () => {
  async function makeEmptyMutationBaseModel(): Promise<AffectedReceiptBlock> {
    const cfg = makeConfig({
      enabled: true,
      providers: ["glob"],
      typecheck: { mode: "verified-projects" },
      globs: [{ match: "**", target: "all", test: ["vitest"] }],
    });
    return await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff: makeDiff({ changedFiles: [] }),
    });
  }

  test("selectMutationFromChangeModel classifies case-insensitive dependency, runtime, policy, fixture, test, and ADR paths", async () => {
    const baseModel = await makeEmptyMutationBaseModel();
    const catCases: readonly [string, string, boolean][] = [
      ["PNPM-LOCK.YAML", "dependency", true],
      [".DENO-VERSION", "runtime", true],
      ["STRYKER.CONFIG.JSON", "policy", true],
      ["fixtures/top.json", "fixture", true],
      ["src/a.fixture.ts", "fixture", true],
      ["src/a.spec.ts", "test", true],
      ["src/a.test.tsx", "test", true],
      ["src/a.test.mts", "test", true],
      ["src/a.test.js", "test", true],
      ["test/helper.ts", "test", true],
      ["src/a.test.ts.bak", "unknown", true],
      ["src/a.test.rs", "unknown", true],
      ["docs/adr/0001.md", "unknown", true],
      ["docs/plain.md", "non-executable", false],
    ];
    for (const [file, expectedCat, expectedBroad] of catCases) {
      const m: AffectedReceiptBlock = { ...baseModel, changedFiles: [{ path: file, status: "M" }] };
      const plan = selectMutationFromChangeModel(m, {
        lane: "normal",
        baseFiles: ["src/a.ts"],
        candidateFiles: ["src/a.ts"],
        productScope: ["src/**/*.ts"],
      });
      expect(plan.categories, file).toEqual([expectedCat]);
      expect(plan.broadened, file).toBe(expectedBroad);
    }
  });

  test("selectMutationFromChangeModel partitions product vs operational populations, filters out-of-scope new files, and walks transitive reverse imports", async () => {
    const baseModel = await makeEmptyMutationBaseModel();
    const complexModel: AffectedReceiptBlock = {
      ...baseModel,
      changedFiles: [
        { path: "test/crit.test.ts", status: "M" },
        { path: "src/z.ts", status: "M" },
        { path: "src/a.ts", status: "M" },
        { path: "src/deleted.ts", status: "D" },
        { path: "src/newProd.ts", status: "A" },
      ],
    };
    const complexPlan = selectMutationFromChangeModel(complexModel, {
      lane: "normal",
      baseFiles: [
        "README.md",
        "src/other.ts",
        "src/zRem.ts",
        "src/deleted.ts",
        "src/z.ts",
        "src/c.ts",
        "src/b.ts",
        "src/a.ts",
        "src/crit.ts",
        "src/ops/guard.ts",
      ],
      candidateFiles: [
        "README.md",
        "docs/out-of-scope-new.md",
        "src/other.ts",
        "src/newProd.ts",
        "src/newDep.ts",
        "src/z.ts",
        "src/c.ts",
        "src/b.ts",
        "src/a.ts",
        "src/crit.ts",
        "src/ops/guard.ts",
        "src/ops/newOp.ts",
      ],
      productScope: ["src/**/*.ts"],
      operationalEnforcementScope: ["src/ops/**/*.ts"],
      reverseImportGraph: {
        "src/a.ts": ["src/b.ts", "src/newDep.ts", "src/zRem.ts"],
        "src/b.ts": ["src/c.ts"],
      },
      criticalModules: [
        { module: "src/other.ts", case: "test/other.test.ts" },
        { module: "src/crit.ts", case: "test/crit.test.ts" },
      ],
    });
    expect(complexPlan.broadened).toBe(false);
    expect(complexPlan.existingFiles).toEqual(["src/a.ts", "src/b.ts", "src/c.ts", "src/crit.ts", "src/z.ts"]);
    expect(complexPlan.newFiles).toEqual(["src/newDep.ts", "src/newProd.ts", "src/ops/newOp.ts"]);
    expect(complexPlan.productNewFiles).toEqual(["src/newDep.ts", "src/newProd.ts"]);
    expect(complexPlan.operationalNewFiles).toEqual(["src/ops/newOp.ts"]);
    expect(complexPlan.removedFiles).toEqual(["src/deleted.ts", "src/zRem.ts"]);
    expect(complexPlan.categories).toEqual(["source", "test"]);
    expect(complexPlan.selectionReasons).toEqual([...complexPlan.selectionReasons].sort(compareText));
    expect(complexPlan.selectionReasons.some((r: string) => r.includes("base source removed or renamed"))).toBe(true);
    expect(complexPlan.selectionReasons.some((r: string) => r.includes("new source measured separately"))).toBe(true);
  });

  test("selectMutationFromChangeModel broadens with unknown-test-impact on a test mapped only to new or removed files", async () => {
    const baseModel = await makeEmptyMutationBaseModel();
    const mappedNonExisting = selectMutationFromChangeModel(
      { ...baseModel, changedFiles: [{ path: "test/x.test.ts", status: "M" }] },
      {
        lane: "normal",
        baseFiles: ["src/a.ts", "src/removed.ts"],
        candidateFiles: ["src/a.ts", "src/added.ts"],
        productScope: ["src/**/*.ts"],
        testToSourceMap: { "test/x.test.ts": ["src/added.ts", "src/removed.ts"] },
      },
    );
    expect(mappedNonExisting.broadened).toBe(true);
    expect(mappedNonExisting.broadenedReasons).toEqual(["unknown-test-impact"]);
  });

  test("selectMutationFromChangeModel broadens a force-full model with its reason, keeps a brand-new file out of existingFiles, and refuses function narrowing", async () => {
    const baseModel = await makeEmptyMutationBaseModel();
    const forceFullModel: AffectedReceiptBlock = {
      ...baseModel,
      mode: "full",
      changedFiles: [
        { path: "pnpm-lock.yaml", status: "M" },
        { path: "biome.json", status: "M" },
      ],
      forceFull: {
        group: "policy",
        reason: "policy changed",
        triggers: [{ group: "policy", reason: "policy changed" }],
      },
    };
    const ffPlan = selectMutationFromChangeModel(forceFullModel, {
      lane: "normal",
      baseFiles: ["src/b.ts", "src/a.ts"],
      candidateFiles: ["src/b.ts", "src/a.ts", "src/brandNew.ts"],
      productScope: ["src/**/*.ts"],
      functionNarrowingProof: { proved: true },
    });
    expect(ffPlan.broadened).toBe(true);
    expect(ffPlan.broadenedReasons).toEqual(["dependency-change", "policy-change"]);
    expect(ffPlan.existingFiles).toEqual(["src/a.ts", "src/b.ts"]);
    expect(ffPlan.newFiles).toEqual(["src/brandNew.ts"]);
    expect(ffPlan.functionNarrowingApplied).toBe(false);
    expect(ffPlan.functionNarrowingReason).toBe("broadened or broad lane selects complete enclosing files");
    expect(
      ffPlan.selectionReasons.some((r: string) => r.includes("change-model force-full (policy: policy changed)")),
    ).toBe(true);
  });

  test("selectMutationFromChangeModel selects all existing files on the broad lane without broadening and refuses function narrowing", async () => {
    const baseModel = await makeEmptyMutationBaseModel();
    const broadNotBroadened = selectMutationFromChangeModel(
      { ...baseModel, changedFiles: [{ path: "src/a.ts", status: "M" }] },
      {
        lane: "broad",
        baseFiles: ["src/b.ts", "src/a.ts"],
        candidateFiles: ["src/b.ts", "src/a.ts"],
        productScope: ["src/**/*.ts"],
        functionNarrowingProof: { proved: true },
      },
    );
    expect(broadNotBroadened.broadened).toBe(false);
    expect(broadNotBroadened.existingFiles).toEqual(["src/a.ts", "src/b.ts"]);
    expect(broadNotBroadened.functionNarrowingApplied).toBe(false);
    expect(broadNotBroadened.functionNarrowingReason).toBe("broadened or broad lane selects complete enclosing files");
  });

  test("selectMutationFromChangeModel applies proved function narrowing with a default reason and does not apply it when added lines and sources are omitted", async () => {
    const baseModel = await makeEmptyMutationBaseModel();
    const fnSrc = "export function f(x: number): number {\n  return x + 1;\n}\n";
    const defaultProvedReason = selectMutationFromChangeModel(
      { ...baseModel, changedFiles: [{ path: "src/a.ts", status: "M" }] },
      {
        lane: "normal",
        baseFiles: ["src/a.ts"],
        candidateFiles: ["src/a.ts"],
        productScope: ["src/**/*.ts"],
        addedLinesByFile: { "src/a.ts": [2] },
        sourceByFile: { "src/a.ts": fnSrc },
        functionNarrowingProof: { proved: true },
      },
    );
    expect(defaultProvedReason.functionNarrowingApplied).toBe(true);
    expect(defaultProvedReason.functionNarrowingReason).toBe("proved enclosing function narrowing applied");

    const missingSourceMaps = selectMutationFromChangeModel(
      { ...baseModel, changedFiles: [{ path: "src/a.ts", status: "M" }] },
      {
        lane: "normal",
        baseFiles: ["src/a.ts"],
        candidateFiles: ["src/a.ts"],
        productScope: ["src/**/*.ts"],
        functionNarrowingProof: { proved: true },
      },
    );
    expect(missingSourceMaps.functionNarrowingApplied).toBe(false);
  });
});

describe("affected/runtimeIdentity input hashing, host versions, and model reuse", () => {
  test("resolveRuntimeIdentity matches input categories case-insensitively, hashes content independently of file order, omits absent categories, sorts inputHashes keys, and records the Node version", async () => {
    const rtA = await resolveRuntimeIdentity({
      evaluatedFiles: ["b/DENO.JSON", "a/deno.json", ".deno-version"],
      readContent: async (file: string) => (file === "a/deno.json" ? '{"v":1}' : undefined),
      overrides: { extraInputHashes: { zExtra: "sha256-z", aExtra: "sha256-a" } },
    });
    const rtB = await resolveRuntimeIdentity({
      evaluatedFiles: [".deno-version", "a/deno.json", "b/DENO.JSON"],
      readContent: async (file: string) => (file === "a/deno.json" ? '{"v":1}' : undefined),
      overrides: { extraInputHashes: { aExtra: "sha256-a", zExtra: "sha256-z" } },
    });
    const rtC = await resolveRuntimeIdentity({
      evaluatedFiles: ["b/DENO.JSON", "a/deno.json", ".deno-version"],
      readContent: async (_file: string) => undefined,
      overrides: { extraInputHashes: { aExtra: "sha256-a", zExtra: "sha256-z" } },
    });
    expect(Object.keys(rtA.inputHashes)).toEqual(["aExtra", "config", "runtimeVersion", "zExtra"]);
    expect(rtA.nodeToolHostVersion).toBe(process.versions.node);
    expect(rtA.inputHashes.config).toBe(rtB.inputHashes.config);
    expect(rtA.inputHashes.config).not.toBe(rtC.inputHashes.config);
    expect(rtA.inputHashes.denort).toBeUndefined();

    const rtUpper = await resolveRuntimeIdentity({
      evaluatedFiles: ["DENO.JSON"],
      readContent: async () => "{}",
    });
    expect(rtUpper.inputHashes.config).toMatch(/^sha256-[a-f0-9]{64}$/u);
  });

  test("resolveRuntimeIdentity reads the globalThis.Deno version, lets overrides replace engine and version, and omits nodeToolHostVersion under Deno", async () => {
    const globalRef = globalThis as unknown as { Deno?: { version?: { deno?: string } } };
    const prevDeno = globalRef.Deno;
    globalRef.Deno = { version: { deno: "2.9.8" } };
    try {
      const underDeno = await resolveRuntimeIdentity({
        evaluatedFiles: [],
        readContent: async () => undefined,
      });
      expect(underDeno.engine).toBe("deno");
      expect(underDeno.version).toBe("2.9.8");
      expect(underDeno.nodeToolHostVersion).toBeUndefined();

      const forcedNodeUnderDeno = await resolveRuntimeIdentity({
        evaluatedFiles: [],
        readContent: async () => undefined,
        overrides: { engine: "node", version: "3.0.0" },
      });
      expect(forcedNodeUnderDeno.engine).toBe("node");
      expect(forcedNodeUnderDeno.version).toBe("3.0.0");
      expect(forcedNodeUnderDeno.nodeToolHostVersion).toBeUndefined();
    } finally {
      if (prevDeno === undefined) {
        delete globalRef.Deno;
      } else {
        globalRef.Deno = prevDeno;
      }
    }
  });

  async function resolveDenoConfigIdentity() {
    return await resolveRuntimeIdentity({
      evaluatedFiles: ["b/DENO.JSON", "a/deno.json", ".deno-version"],
      readContent: async (file: string) => (file === "a/deno.json" ? '{"v":1}' : undefined),
      overrides: { extraInputHashes: { zExtra: "sha256-z", aExtra: "sha256-a" } },
    });
  }

  test("computeTargetIdentities ignores the input order and omits the test identity of a typecheck-only target", async () => {
    const rtA = await resolveDenoConfigIdentity();
    const id1 = computeTargetIdentities({
      targetId: "t",
      provider: "p",
      commands: { test: ["vitest"], typecheck: ["tsrs"] },
      files: ["b.ts", "a.ts"],
      runtimeAssets: ["r2", "r1"],
      nonImportInputs: ["n2", "n1"],
      runtimeIdentity: rtA,
    });
    const id2 = computeTargetIdentities({
      targetId: "t",
      provider: "p",
      commands: { test: ["vitest"], typecheck: ["tsrs"] },
      files: ["a.ts", "b.ts"],
      runtimeAssets: ["r1", "r2"],
      nonImportInputs: ["n1", "n2"],
      runtimeIdentity: rtA,
    });
    expect(id1).toEqual(id2);
    const tcOnlyIds = computeTargetIdentities({
      targetId: "t",
      provider: "p",
      commands: { typecheck: ["tsrs"] },
      files: ["a.ts"],
      runtimeAssets: [],
      nonImportInputs: [],
      runtimeIdentity: rtA,
    });
    expect(tcOnlyIds.test).toBeUndefined();
    expect(tcOnlyIds.typecheck).toMatch(/^sha256-[a-f0-9]{64}$/u);
  });

  test("computeModelHash ignores the provider order, reads an undefined evaluatedSha as head and an undefined config as null, and changes with evaluatedSha and config", async () => {
    const rtA = await resolveDenoConfigIdentity();
    const mh1 = computeModelHash({
      base: "1".repeat(40),
      head: "2".repeat(40),
      evaluatedSha: undefined,
      snapshotHash: "sha256-x",
      runtimeIdentity: rtA,
      affectedConfig: undefined,
      providerIds: ["z", "a"],
    });
    const mh2 = computeModelHash({
      base: "1".repeat(40),
      head: "2".repeat(40),
      evaluatedSha: "2".repeat(40),
      snapshotHash: "sha256-x",
      runtimeIdentity: rtA,
      affectedConfig: null,
      providerIds: ["a", "z"],
    });
    const mhDiffCfg = computeModelHash({
      base: "1".repeat(40),
      head: "2".repeat(40),
      evaluatedSha: "3".repeat(40),
      snapshotHash: "sha256-x",
      runtimeIdentity: rtA,
      affectedConfig: { enabled: true },
      providerIds: ["a", "z"],
    });
    expect(mh1).toBe(mh2);
    expect(mh1).not.toBe(mhDiffCfg);
  });

  test("canReuseSelectionModel reads an undefined evaluatedSha as head, reports another evaluatedSha, and omits the modelHash reason beside a changed snapshotHash", async () => {
    const model = await evaluateChangeModel({
      root: "/repo",
      config: makeConfig({ enabled: true, providers: ["glob"], typecheck: { mode: "verified-projects" }, globs: [] }),
      diff: makeDiff({ evaluatedSha: undefined }),
    });
    expect(canReuseSelectionModel(model, { ...model, evaluatedSha: model.head })).toEqual({
      reusable: true,
      reasons: [],
    });
    expect(canReuseSelectionModel(model, { ...model, evaluatedSha: "9".repeat(40) }).reasons).toEqual([
      "evaluated snapshot revision changed",
    ]);
    expect(
      canReuseSelectionModel(model, {
        ...model,
        snapshotHash: `sha256-${"9".repeat(64)}`,
        modelHash: `sha256-${"8".repeat(64)}`,
      }).reasons,
    ).toEqual(["checked input snapshot hash changed"]);
  });
});

describe("gate integration with affected selection and typecheck/test execution", () => {
  const VITEST_OK = `${JSON.stringify({
    success: true,
    numTotalTests: 1,
    numPassedTests: 1,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
  })}\n`;

  function asStageQualityOptions(raw: Record<string, unknown>): StageQualityOptions {
    return raw as unknown as StageQualityOptions;
  }

  function asDirectGateContext(raw: Record<string, unknown>): DirectGateContext {
    return raw as unknown as DirectGateContext;
  }

  function asGateRunnerOptions(raw: Record<string, unknown>): GateRunnerOptions {
    return raw as unknown as GateRunnerOptions;
  }

  function makeSyntheticAffectedModel(
    baseSha: string,
    headSha: string,
    overrides: Partial<AffectedReceiptBlock> = {},
  ): AffectedReceiptBlock {
    return {
      mode: "affected",
      base: baseSha,
      head: headSha,
      testedMergeSha: headSha,
      evaluatedSha: headSha,
      snapshotHash: `sha256-${"a".repeat(64)}`,
      modelHash: `sha256-${"b".repeat(64)}`,
      changedFiles: [{ path: "src/a.ts", status: "M" }],
      providers: [],
      targets: [],
      forceFull: null,
      typecheckFallback: null,
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: [] },
      execution: {
        selectionMode: "affected",
        cacheReuseAllowed: true,
        uncachedFullRequired: false,
        completeScopeGates: ["G5", "G2-coverage"],
        freshOnlyGates: ["G1", "G4", "G6", "G7", "G8", "G9", "G11", "G12", "critical-acceptance"],
      },
      runtimeIdentity: { engine: "node", version: "26.0.0", channel: "stable", form: "source", inputHashes: {} },
      criticalAcceptance: {
        outsideOrdinarySelection: true,
        cacheReuseAllowed: false,
        policyProtected: true,
        cases: [],
      },
      ...overrides,
    };
  }

  function makeStageQualityHost(
    root: string,
    shaB: string,
    _shaH: string,
    files: Record<string, string>,
    baseFiles: Record<string, string> = files,
  ) {
    const lsTree = (map: Record<string, string>) => `${Object.keys(map).join("\0")}\0`;
    return responderHost(
      [
        [
          ({ program, args }: { program: string; args: string[] }) =>
            program === "git" && args[0] === "ls-tree" && args[3] === shaB,
          { stdout: lsTree(baseFiles) },
        ],
        [
          ({ program, args }: { program: string; args: string[] }) => program === "git" && args[0] === "ls-tree",
          { stdout: lsTree(files) },
        ],
        [
          ({ program, args }: { program: string; args: string[] }) => program === "git" && args[0] === "diff",
          { stdout: "src/a.ts\0" },
        ],
        [
          ({ program, args }: { program: string; args: string[] }) => program === "git" && args[0] === "status",
          { stdout: "" },
        ],
        [
          ({ program, args }: { program: string; args: string[] }) => program === "git" && args[0] === "show",
          ({ args }: { args: string[] }) => {
            const spec = args[1] ?? "";
            const idx = spec.indexOf(":");
            const rev = spec.slice(0, idx);
            const path = spec.slice(idx + 1);
            const map = rev === shaB ? baseFiles : files;
            return path in map ? { stdout: map[path] } : { status: 128, stderr: "missing" };
          },
        ],
        [
          ({ program, args }: { program: string; args: string[] }) => program === "pnpm" && args.includes("vitest"),
          { stdout: VITEST_OK },
        ],
        [({ args }: { args: string[] }) => args[0] === "--version", { stdout: "deno 2.9.8\n" }],
        [({ args }: { args: string[] }) => args[0] === "check", { stdout: "" }],
        [({ program }: { program: string }) => program === "pnpm" || program === "node", { stdout: "" }],
      ],
      root,
    );
  }

  const gateBaseSha = "1".repeat(40);
  const gateHeadSha = "2".repeat(40);
  const gateOtherSha = "3".repeat(40);
  const gateRepoFiles: Record<string, string> = {
    "src/a.ts": "export const a = 1;\n",
    "test/a.test.ts": "export const ok = true;\n",
    "docs/notes.md": "# notes\n",
    "pnpm-lock.yaml": "lockfileVersion: 9\n",
  };

  function makeStageQualityRoot(): string {
    const root = mkdtempSync(join(tmpdir(), "superman-sq-"));
    dirs.push(root);
    return root;
  }

  function makeStageGateRoot(): {
    root: string;
    writeCfg: (enabled: boolean) => void;
    makeGrHost: (branchOut?: string) => ReturnType<typeof responderHost>;
  } {
    const root = mkdtempSync(join(tmpdir(), "superman-gr-"));
    dirs.push(root);
    const gitDir = join(root, ".git");
    mkdirSync(gitDir, { recursive: true });
    const writeCfg = (enabled: boolean) => {
      const cfg = makeConfig({
        enabled,
        providers: ["glob"],
        typecheck: { mode: "verified-projects" },
        globs: [{ match: "src/**", target: "src", test: ["pnpm", "exec", "vitest", "run", "src"] }],
      });
      writeFileSync(join(root, "superman.config.json"), `${JSON.stringify(cfg, null, 2)}\n`);
    };
    const makeGrHost = (branchOut = "") =>
      responderHost(
        [
          [
            ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("--absolute-git-dir"),
            { stdout: `${gitDir}\n${gitDir}\n${root}\n` },
          ],
          [({ args }: { args: string[] }) => args[1] === "--show-toplevel", { stdout: `${root}\n` }],
          [
            ({ args }: { args: string[] }) => args[0] === "rev-parse" && args.includes("HEAD^{commit}"),
            { stdout: `${gateHeadSha}\n` },
          ],
          [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${gateBaseSha}\n` }],
          [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: branchOut }],
          [({ args }: { args: string[] }) => args[0] === "merge-base", { stdout: `${gateBaseSha}\n` }],
          [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "M\0src/a.ts\0" }],
          [
            ({ args }: { args: string[] }) => args[0] === "ls-tree",
            { stdout: `100644 blob ${gateHeadSha}\tsrc/a.ts\0` },
          ],
          [({ args }: { args: string[] }) => args[0] === "--literal-pathspecs", { stdout: "" }],
        ],
        root,
      );
    return { root, writeCfg, makeGrHost };
  }

  test("evaluateFullStageQuality deduplicates duplicate typecheck, test, and overlapping critical argvs to one execution each", async () => {
    const root = makeStageQualityRoot();
    const hDedup = makeStageQualityHost(root, gateBaseSha, gateHeadSha, gateRepoFiles);
    const dedupModel = makeSyntheticAffectedModel(gateBaseSha, gateHeadSha, {
      targets: [
        {
          id: "p:t1",
          provider: "p",
          kind: "ordinary",
          files: ["src/a.ts"],
          reasons: ["r1"],
          commands: {
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "a.json"],
            test: [
              "pnpm",
              "exec",
              "vitest",
              "run",
              "--config",
              "vitest.config.ts",
              "--no-cache",
              "--reporter=json",
              "test/crit.test.ts",
            ],
          },
          identities: {},
        },
        {
          id: "p:t2",
          provider: "p",
          kind: "ordinary",
          files: ["src/a.ts"],
          reasons: ["r2"],
          commands: {
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "a.json"],
            test: [
              "pnpm",
              "exec",
              "vitest",
              "run",
              "--config",
              "vitest.config.ts",
              "--no-cache",
              "--reporter=json",
              "test/crit.test.ts",
            ],
          },
          identities: {},
        },
      ],
      criticalAcceptance: {
        outsideOrdinarySelection: true,
        cacheReuseAllowed: false,
        policyProtected: true,
        cases: [
          {
            id: "c1",
            module: "src/a.ts",
            case: "test/crit.test.ts",
            runner: "vitest",
            reason: "critical",
          },
        ],
      },
    });
    const dedupRes = await evaluateFullStageQuality(
      asStageQualityOptions({
        root,
        stage: "pre-pr",
        baseSha: gateBaseSha,
        headSha: gateHeadSha,
        evaluatedSha: gateHeadSha,
        branch: "ticket/demo-01",
        gate: "G2",
        typecheck: [["pnpm", "exec", "tsrs", "--noEmit"]],
        testArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
        affectedModel: dedupModel,
        host: hDedup.host,
        env: cleanAffectedEnv(),
      }),
    );
    expect(dedupRes.results[0]).toMatchObject({ status: "pass" });
    expect(dedupRes.verdict).toBe("pass");
    expect(
      hDedup.calls.filter(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("a.json"),
      ),
    ).toHaveLength(1);
    expect(
      hDedup.calls.filter(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("test/crit.test.ts"),
      ),
    ).toHaveLength(1);
    expect(
      hDedup.calls.filter((c: { program: string; args: string[] }) => c.program === "git" && c.args[0] === "diff"),
    ).toHaveLength(0);
  });

  test("evaluateFullStageQuality ignores narrowed targets in full mode and still executes critical acceptance fresh", async () => {
    const root = makeStageQualityRoot();
    const fullFiles: Record<string, string> = {
      ...gateRepoFiles,
      ".superman/deno-bootstrap/critical/vitest.config.mjs": "export default {};\n",
      ".superman/deno-bootstrap/critical/sample.critical.test.ts": "export const ok = true;\n",
    };
    const hFull = makeStageQualityHost(root, gateBaseSha, gateHeadSha, fullFiles);
    const fullModel = makeSyntheticAffectedModel(gateBaseSha, gateHeadSha, {
      mode: "full",
      targets: [
        {
          id: "p:t1",
          provider: "p",
          kind: "ordinary",
          files: ["src/a.ts"],
          reasons: ["r1"],
          commands: {
            typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "a.json"],
            test: ["pnpm", "exec", "vitest", "run", "apps/narrow"],
          },
          identities: {},
        },
      ],
      forceFull: { group: "policy", reason: "forced", triggers: [{ group: "policy", reason: "forced" }] },
      criticalAcceptance: {
        outsideOrdinarySelection: true,
        cacheReuseAllowed: false,
        policyProtected: true,
        cases: [
          {
            id: "c-boot",
            module: ".superman/deno-bootstrap/raw-gates.ts",
            case: ".superman/deno-bootstrap/critical/sample.critical.test.ts",
            runner: "vitest",
            reason: "critical",
          },
        ],
      },
    });
    const fullRes = await evaluateFullStageQuality(
      asStageQualityOptions({
        root,
        stage: "pre-pr",
        baseSha: gateBaseSha,
        evaluatedSha: gateHeadSha,
        branch: "ticket/demo-01",
        gate: "G2",
        typecheck: [["pnpm", "exec", "tsrs", "--noEmit"]],
        testArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
        affectedModel: fullModel,
        host: hFull.host,
        env: cleanAffectedEnv(),
      }),
    );
    expect(fullRes.verdict).toBe("pass");
    expect(
      hFull.calls.some((c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("a.json")),
    ).toBe(false);
    expect(
      hFull.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("apps/narrow"),
      ),
    ).toBe(false);
    expect(
      hFull.calls.some(
        (c: { program: string; args: string[] }) =>
          c.program === "pnpm" && c.args.includes("vitest.config.ts") && !c.args.includes("sample.critical.test.ts"),
      ),
    ).toBe(true);
    expect(
      hFull.calls.some(
        (c: { program: string; args: string[] }) =>
          c.program === "pnpm" &&
          c.args.includes(".superman/deno-bootstrap/critical/vitest.config.mjs") &&
          c.args.includes("--no-cache") &&
          c.args.includes(".superman/deno-bootstrap/critical/sample.critical.test.ts"),
      ),
    ).toBe(true);
    expect(
      hFull.calls.filter((c: { program: string; args: string[] }) => c.program === "git" && c.args[0] === "diff"),
    ).toHaveLength(1);
  });

  test("evaluateFullStageQuality runs the full tests for a commandless target or a changed file that only a typecheck-only target covers, and stays narrow when the typecheck-only target covers a tested or an unchanged file", async () => {
    const root = makeStageQualityRoot();
    const hCmdless = makeStageQualityHost(root, gateBaseSha, gateHeadSha, gateRepoFiles);
    const narrowTestTarget: AffectedReceiptBlock["targets"][number] = {
      id: "g:t1",
      provider: "glob",
      kind: "ordinary",
      files: ["src/a.ts"],
      reasons: ["r1"],
      commands: { test: ["pnpm", "exec", "vitest", "run", "apps/narrow"] },
      identities: {},
    };
    const cmdlessModel = makeSyntheticAffectedModel(gateBaseSha, gateHeadSha, {
      targets: [
        narrowTestTarget,
        {
          id: "ext:empty",
          provider: "ext",
          kind: "ordinary",
          files: ["src/a.ts"],
          reasons: ["r2"],
          commands: {},
          identities: {},
        },
      ],
    });
    await evaluateFullStageQuality(
      asStageQualityOptions({
        root,
        stage: "pre-pr",
        baseSha: gateBaseSha,
        evaluatedSha: gateHeadSha,
        branch: "ticket/demo-01",
        gate: "G2",
        typecheck: [["pnpm", "exec", "tsrs", "--noEmit"]],
        testArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
        affectedModel: cmdlessModel,
        host: hCmdless.host,
        env: cleanAffectedEnv(),
      }),
    );
    expect(
      hCmdless.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("vitest.config.ts"),
      ),
    ).toBe(true);
    expect(
      hCmdless.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("apps/narrow"),
      ),
    ).toBe(false);

    const hMixed = makeStageQualityHost(root, gateBaseSha, gateHeadSha, gateRepoFiles);
    const mixedModel = makeSyntheticAffectedModel(gateBaseSha, gateHeadSha, {
      targets: [
        narrowTestTarget,
        {
          id: "projects:a",
          provider: "projects",
          kind: "ordinary",
          files: ["src/a.ts"],
          reasons: ["r2"],
          commands: { typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "a.json"] },
          identities: {},
        },
      ],
    });
    await evaluateFullStageQuality(
      asStageQualityOptions({
        root,
        stage: "pre-pr",
        baseSha: gateBaseSha,
        evaluatedSha: gateHeadSha,
        branch: "ticket/demo-01",
        gate: "G2",
        typecheck: [["pnpm", "exec", "tsrs", "--noEmit"]],
        testArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
        affectedModel: mixedModel,
        host: hMixed.host,
        env: cleanAffectedEnv(),
      }),
    );
    expect(
      hMixed.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("apps/narrow"),
      ),
    ).toBe(true);
    expect(
      hMixed.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("vitest.config.ts"),
      ),
    ).toBe(false);

    const hMixedMiss = makeStageQualityHost(root, gateBaseSha, gateHeadSha, {
      ...gateRepoFiles,
      "src/b.ts": "export const b = 1;\n",
    });
    const mixedMissModel = makeSyntheticAffectedModel(gateBaseSha, gateHeadSha, {
      changedFiles: [
        { path: "src/a.ts", status: "M" },
        { path: "src/b.ts", status: "M" },
      ],
      targets: [
        narrowTestTarget,
        {
          id: "projects:b",
          provider: "projects",
          kind: "ordinary",
          files: ["src/b.ts"],
          reasons: ["r2"],
          commands: { typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "b.json"] },
          identities: {},
        },
      ],
    });
    await evaluateFullStageQuality(
      asStageQualityOptions({
        root,
        stage: "pre-pr",
        baseSha: gateBaseSha,
        evaluatedSha: gateHeadSha,
        branch: "ticket/demo-01",
        gate: "G2",
        typecheck: [["pnpm", "exec", "tsrs", "--noEmit"]],
        testArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
        affectedModel: mixedMissModel,
        host: hMixedMiss.host,
        env: cleanAffectedEnv(),
      }),
    );
    expect(
      hMixedMiss.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("vitest.config.ts"),
      ),
    ).toBe(true);
    expect(
      hMixedMiss.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("apps/narrow"),
      ),
    ).toBe(false);

    const hRevDep = makeStageQualityHost(root, gateBaseSha, gateHeadSha, {
      ...gateRepoFiles,
      "src/b.ts": "export const b = 1;\n",
    });
    const revDepModel = makeSyntheticAffectedModel(gateBaseSha, gateHeadSha, {
      changedFiles: [{ path: "src/a.ts", status: "M" }],
      targets: [
        narrowTestTarget,
        {
          id: "projects:b",
          provider: "projects",
          kind: "ordinary",
          files: ["src/b.ts"],
          reasons: ["src/a.ts → projects:a → projects:b (project-reference)"],
          commands: { typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "b.json"] },
          identities: {},
        },
      ],
    });
    await evaluateFullStageQuality(
      asStageQualityOptions({
        root,
        stage: "pre-pr",
        baseSha: gateBaseSha,
        evaluatedSha: gateHeadSha,
        branch: "ticket/demo-01",
        gate: "G2",
        typecheck: [["pnpm", "exec", "tsrs", "--noEmit"]],
        testArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
        affectedModel: revDepModel,
        host: hRevDep.host,
        env: cleanAffectedEnv(),
      }),
    );
    expect(
      hRevDep.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("apps/narrow"),
      ),
    ).toBe(true);
    expect(
      hRevDep.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("vitest.config.ts"),
      ),
    ).toBe(false);
  });

  test("evaluateFullStageQuality prefers typecheckFallback over the typecheck command of a typecheck-only target and runs both the full tests and the critical case", async () => {
    const root = makeStageQualityRoot();
    const hTcOnlyFb = makeStageQualityHost(root, gateBaseSha, gateHeadSha, gateRepoFiles);
    const tcOnlyFbModel = makeSyntheticAffectedModel(gateBaseSha, gateHeadSha, {
      targets: [
        {
          id: "projects:a",
          provider: "projects",
          kind: "ordinary",
          files: ["src/other.ts"],
          reasons: ["r2"],
          commands: { typecheck: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "other.json"] },
          identities: {},
        },
      ],
      typecheckFallback: {
        reason: "unverified-project-graph",
        command: ["pnpm", "exec", "tsrs", "--noEmit", "--fallback-custom"],
      },
      criticalAcceptance: {
        outsideOrdinarySelection: true,
        cacheReuseAllowed: false,
        policyProtected: true,
        cases: [
          {
            id: "c1",
            module: "src/a.ts",
            case: "test/crit.test.ts",
            runner: "vitest",
            reason: "critical",
          },
        ],
      },
    });
    const tcOnlyFbRes = await evaluateFullStageQuality(
      asStageQualityOptions({
        root,
        stage: "pre-pr",
        baseSha: gateBaseSha,
        evaluatedSha: gateHeadSha,
        branch: "ticket/demo-01",
        gate: "G2",
        typecheck: [["pnpm", "exec", "tsrs", "--noEmit"]],
        testArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
        affectedModel: tcOnlyFbModel,
        host: hTcOnlyFb.host,
        env: cleanAffectedEnv(),
      }),
    );
    expect(tcOnlyFbRes.verdict).toBe("pass");
    expect(
      hTcOnlyFb.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("--fallback-custom"),
      ),
    ).toBe(true);
    expect(
      hTcOnlyFb.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("other.json"),
      ),
    ).toBe(false);
    expect(
      hTcOnlyFb.calls.some(
        (c: { program: string; args: string[] }) =>
          c.program === "pnpm" && c.args.includes("vitest.config.ts") && !c.args.includes("test/crit.test.ts"),
      ),
    ).toBe(true);
    expect(
      hTcOnlyFb.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("test/crit.test.ts"),
      ),
    ).toBe(true);
  });

  test("evaluateFullStageQuality runs the full tests on empty targets and reuses affectedModel when headSha is omitted", async () => {
    const root = makeStageQualityRoot();
    const hEmpty = makeStageQualityHost(root, gateBaseSha, gateHeadSha, gateRepoFiles);
    await evaluateFullStageQuality(
      asStageQualityOptions({
        root,
        stage: "pre-pr",
        baseSha: gateBaseSha,
        evaluatedSha: gateHeadSha,
        branch: "ticket/demo-01",
        gate: "G2",
        typecheck: [["pnpm", "exec", "tsrs", "--noEmit"]],
        testArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
        affectedModel: makeSyntheticAffectedModel(gateBaseSha, gateHeadSha, { targets: [], typecheckFallback: null }),
        host: hEmpty.host,
        env: cleanAffectedEnv(),
      }),
    );
    expect(
      hEmpty.calls.some(
        (c: { program: string; args: string[] }) => c.program === "pnpm" && c.args.includes("vitest.config.ts"),
      ),
    ).toBe(true);
    expect(
      hEmpty.calls.filter((c: { program: string; args: string[] }) => c.program === "git" && c.args[0] === "diff"),
    ).toHaveLength(0);
  });

  test("evaluateFullStageQuality reads a fresh git diff when base, head, or evaluatedSha of affectedModel differs and reuses a model without evaluatedSha whose head matches", async () => {
    const root = makeStageQualityRoot();
    for (const [mBase, mHead, mEval, optHead, optEval] of [
      [gateOtherSha, gateHeadSha, gateHeadSha, gateHeadSha, gateHeadSha],
      [gateBaseSha, gateOtherSha, gateHeadSha, gateHeadSha, gateHeadSha],
      [gateBaseSha, gateOtherSha, gateOtherSha, undefined, gateHeadSha],
      [gateBaseSha, gateHeadSha, gateOtherSha, gateHeadSha, gateOtherSha],
      [gateBaseSha, gateHeadSha, gateOtherSha, gateHeadSha, gateHeadSha],
    ] as const) {
      const hMis = makeStageQualityHost(root, gateBaseSha, optEval, gateRepoFiles);
      await evaluateFullStageQuality(
        asStageQualityOptions({
          root,
          stage: "pre-pr",
          baseSha: gateBaseSha,
          headSha: optHead,
          evaluatedSha: optEval,
          branch: "ticket/demo-01",
          gate: "G2",
          typecheck: [["pnpm", "exec", "tsrs", "--noEmit"]],
          testArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
          affectedModel: makeSyntheticAffectedModel(mBase, mHead, { evaluatedSha: mEval }),
          host: hMis.host,
          env: cleanAffectedEnv(),
        }),
      );
      expect(
        hMis.calls.filter((c: { program: string; args: string[] }) => c.program === "git" && c.args[0] === "diff"),
      ).toHaveLength(1);
    }

    const hNoEvalField = makeStageQualityHost(root, gateBaseSha, gateHeadSha, gateRepoFiles);
    const modelWithoutEval = makeSyntheticAffectedModel(gateBaseSha, gateHeadSha, { evaluatedSha: undefined });
    await evaluateFullStageQuality(
      asStageQualityOptions({
        root,
        stage: "pre-pr",
        baseSha: gateBaseSha,
        headSha: gateHeadSha,
        evaluatedSha: gateHeadSha,
        branch: "ticket/demo-01",
        gate: "G2",
        typecheck: [["pnpm", "exec", "tsrs", "--noEmit"]],
        testArgv: ["pnpm", "exec", "vitest", "run", "--config", "vitest.config.ts"],
        affectedModel: modelWithoutEval,
        host: hNoEvalField.host,
        env: cleanAffectedEnv(),
      }),
    );
    expect(
      hNoEvalField.calls.filter(
        (c: { program: string; args: string[] }) => c.program === "git" && c.args[0] === "diff",
      ),
    ).toHaveLength(0);
  });

  test("evaluateFullStageQuality runs Stryker for a rename whose oldPath or path is pnpm-lock.yaml and skips it for a modified docs file", async () => {
    const root = makeStageQualityRoot();
    const g6Files: Record<string, string> = {
      "src/a.ts": "export const a = 1;\n",
      "test/a.test.ts": "export const ok = true;\n",
      "docs/notes.md": "# notes\n",
      "stryker.config.json": JSON.stringify({
        testRunner: "vitest",
        incremental: false,
        mutator: { excludedMutations: ["StringLiteral"] },
      }),
    };
    const hRenOldG6 = makeStageQualityHost(root, gateBaseSha, gateHeadSha, g6Files);
    await evaluateFullStageQuality(
      asStageQualityOptions({
        root,
        stage: "pre-pr",
        baseSha: gateBaseSha,
        headSha: gateHeadSha,
        evaluatedSha: gateHeadSha,
        branch: "ticket/demo-01",
        gate: "G6",
        affectedModel: makeSyntheticAffectedModel(gateBaseSha, gateHeadSha, {
          changedFiles: [{ status: "R", oldPath: "pnpm-lock.yaml", path: "docs/notes.md" }],
        }),
        host: hRenOldG6.host,
        env: cleanAffectedEnv(),
      }),
    );
    const hRenNewG6 = makeStageQualityHost(root, gateBaseSha, gateHeadSha, g6Files);
    await evaluateFullStageQuality(
      asStageQualityOptions({
        root,
        stage: "pre-pr",
        baseSha: gateBaseSha,
        headSha: gateHeadSha,
        evaluatedSha: gateHeadSha,
        branch: "ticket/demo-01",
        gate: "G6",
        affectedModel: makeSyntheticAffectedModel(gateBaseSha, gateHeadSha, {
          changedFiles: [{ status: "R", oldPath: "docs/old.md", path: "pnpm-lock.yaml" }],
        }),
        host: hRenNewG6.host,
        env: cleanAffectedEnv(),
      }),
    );
    const hDocG6 = makeStageQualityHost(root, gateBaseSha, gateHeadSha, g6Files);
    const docG6 = await evaluateFullStageQuality(
      asStageQualityOptions({
        root,
        stage: "pre-pr",
        baseSha: gateBaseSha,
        headSha: gateHeadSha,
        evaluatedSha: gateHeadSha,
        branch: "ticket/demo-01",
        gate: "G6",
        affectedModel: makeSyntheticAffectedModel(gateBaseSha, gateHeadSha, {
          changedFiles: [{ status: "M", path: "docs/notes.md" }],
        }),
        host: hDocG6.host,
        env: cleanAffectedEnv(),
      }),
    );
    expect(hRenOldG6.calls.some((c: { args: string[] }) => c.args.includes("stryker"))).toBe(true);
    expect(hRenNewG6.calls.some((c: { args: string[] }) => c.args.includes("stryker"))).toBe(true);
    expect(hDocG6.calls.some((c: { args: string[] }) => c.args.includes("stryker"))).toBe(false);
    expect(docG6.results[0]?.reason).toContain("undeclared n/a");
  });

  test("runStageGate resolves detached-HEAD push branch from GITHUB_REF and blocks tag-push spoofing via GITHUB_REF_TYPE", async () => {
    const { root, writeCfg, makeGrHost } = makeStageGateRoot();
    writeCfg(true);
    const pushHeads = await runStageGate(
      asGateRunnerOptions({
        cwd: root,
        stage: "ci",
        base: gateBaseSha,
        gate: "G4",
        affected: true,
        receipt: ".superman-ci/push-heads.json",
        host: makeGrHost("").host,
        env: cleanAffectedEnv({
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF: "refs/heads/main",
          GITHUB_SHA: gateHeadSha,
        }),
      }),
    );
    const rPushHeads = JSON.parse(readFileSync(pushHeads.receipt as string, "utf8")) as {
      branch?: string;
      affected?: AffectedReceiptBlock;
    };
    expect(rPushHeads.branch).toBe("main");
    expect(rPushHeads.affected?.forceFull?.group).toBe("base-branch-push");

    const pushTag = await runStageGate(
      asGateRunnerOptions({
        cwd: root,
        stage: "ci",
        base: gateBaseSha,
        gate: "G4",
        affected: true,
        receipt: ".superman-ci/push-tag.json",
        host: makeGrHost("").host,
        env: cleanAffectedEnv({
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF: "refs/tags/main",
          GITHUB_REF_NAME: "main",
          GITHUB_REF_TYPE: "tag",
          GITHUB_SHA: gateHeadSha,
        }),
      }),
    );
    const rPushTag = JSON.parse(readFileSync(pushTag.receipt as string, "utf8")) as {
      branch?: string;
      results: { gate: string; status: string; reason?: string }[];
    };
    expect(pushTag.code).toBe(1);
    expect(rPushTag.branch).toBeUndefined();
    expect(rPushTag.results[0]).toMatchObject({
      gate: "G9",
      status: "fail",
      reason: "G9: missing CI pull-request identity evidence",
    });

    for (const [suffix, refType] of [
      ["tag", "tag"],
      ["unset", undefined],
      ["other", "other"],
    ] as const) {
      const pushRefused = await runStageGate(
        asGateRunnerOptions({
          cwd: root,
          stage: "ci",
          base: gateBaseSha,
          gate: "G4",
          affected: true,
          receipt: `.superman-ci/push-noref-${suffix}.json`,
          host: makeGrHost("").host,
          env: cleanAffectedEnv({
            GITHUB_ACTIONS: "true",
            GITHUB_EVENT_NAME: "push",
            GITHUB_REF_NAME: "main",
            ...(refType ? { GITHUB_REF_TYPE: refType } : {}),
            GITHUB_SHA: gateHeadSha,
          }),
        }),
      );
      const rPushRefused = JSON.parse(readFileSync(pushRefused.receipt as string, "utf8")) as {
        branch?: string;
        results: { gate: string; status: string; reason?: string }[];
      };
      expect(pushRefused.code, suffix).toBe(1);
      expect(rPushRefused.branch, suffix).toBeUndefined();
      expect(rPushRefused.results[0], suffix).toMatchObject({
        gate: "G9",
        status: "fail",
        reason: "G9: missing CI pull-request identity evidence",
      });
    }

    const pushNameOnly = await runStageGate(
      asGateRunnerOptions({
        cwd: root,
        stage: "ci",
        base: gateBaseSha,
        gate: "G4",
        affected: true,
        receipt: ".superman-ci/push-name-only.json",
        host: makeGrHost("").host,
        env: cleanAffectedEnv({
          GITHUB_ACTIONS: "true",
          GITHUB_EVENT_NAME: "push",
          GITHUB_REF_NAME: "main",
          GITHUB_REF_TYPE: "branch",
          GITHUB_SHA: gateHeadSha,
        }),
      }),
    );
    const rPushNameOnly = JSON.parse(readFileSync(pushNameOnly.receipt as string, "utf8")) as {
      branch?: string;
      affected?: AffectedReceiptBlock;
    };
    expect(rPushNameOnly.branch).toBe("main");
    expect(rPushNameOnly.affected?.forceFull?.group).toBe("base-branch-push");
  });

  async function runDetachedNonPushStageGate(
    root: string,
    host: ReturnType<typeof responderHost>["host"],
  ): Promise<{ branch?: string; affected?: AffectedReceiptBlock }> {
    const nonPush = await runStageGate(
      asGateRunnerOptions({
        cwd: root,
        stage: "pre-pr",
        base: gateBaseSha,
        gate: "G4",
        affected: false,
        receipt: ".superman-ci/non-push.json",
        host,
        env: cleanAffectedEnv({ GITHUB_REF_NAME: "main", GITHUB_REF: "refs/heads/main" }),
      }),
    );
    return JSON.parse(readFileSync(nonPush.receipt as string, "utf8")) as {
      branch?: string;
      affected?: AffectedReceiptBlock;
    };
  }

  test("runStageGate ignores GITHUB_REF_NAME and GITHUB_REF on detached non-push events", async () => {
    const { root, writeCfg, makeGrHost } = makeStageGateRoot();
    writeCfg(true);
    const rNonPush = await runDetachedNonPushStageGate(root, makeGrHost("").host);
    expect(rNonPush.branch).toBeUndefined();
  });

  test("runStageGate records a full-mode receipt.affected when --affected is not requested and when affected.enabled is false", async () => {
    const { root, writeCfg, makeGrHost } = makeStageGateRoot();
    writeCfg(true);
    const rNonPush = await runDetachedNonPushStageGate(root, makeGrHost("").host);
    expect(rNonPush.affected?.mode).toBe("full");
    expect(rNonPush.affected?.forceFull?.reason).toContain("--affected not requested");

    writeCfg(false);
    const disabledReq = await runStageGate(
      asGateRunnerOptions({
        cwd: root,
        stage: "pre-pr",
        base: gateBaseSha,
        gate: "G4",
        affected: true,
        receipt: ".superman-ci/disabled-req.json",
        host: makeGrHost("ticket/demo-01\n").host,
        env: cleanAffectedEnv(),
      }),
    );
    const rDisabledReq = JSON.parse(readFileSync(disabledReq.receipt as string, "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(rDisabledReq.affected?.mode).toBe("full");
    expect(rDisabledReq.affected?.forceFull?.reason).toContain("affected.enabled is false");
  });

  test("preCommit omits receipt.affected when affected.enabled is false", async () => {
    const { root, writeCfg } = makeStageGateRoot();
    writeCfg(false);
    const pcHost = responderHost(
      [
        [({ args }: { args: string[] }) => args[1] === "--show-toplevel", { stdout: `${root}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "" }],
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/demo-01\n" }],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args[1] === "--git-path",
          { stdout: ".git/superman/receipts\n" },
        ],
        [
          ({ args }: { args: string[] }) => args[0] === "rev-parse" && args[1] === "--verify",
          { status: 128, stderr: "not found" },
        ],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${gateHeadSha}\n` }],
        [({ args }: { args: string[] }) => args[0] === "ls-tree", { stdout: `100644 blob ${gateHeadSha}\tsrc/a.ts\0` }],
        [({ args }: { args: string[] }) => args[0] === "ls-files", { stdout: `100644 ${gateHeadSha} 0\tsrc/a.ts\0` }],
        [() => true, { stdout: "" }],
      ],
      root,
    );
    const pcRes = await preCommit(root, { host: pcHost.host, env: cleanAffectedEnv() });
    expect(pcRes.code).toBe(0);
    const pcReceiptDir = join(root, ".git", "superman", "receipts");
    const pcFile = readdirSync(pcReceiptDir).find((f: string) => f.startsWith("gate.pre-commit-"));
    const pcReceipt = JSON.parse(readFileSync(join(pcReceiptDir, pcFile as string), "utf8")) as {
      affected?: AffectedReceiptBlock;
    };
    expect(pcReceipt.affected).toBeUndefined();
  });

  function makeG2WithoutTestArgvs() {
    const hFallback = responderHost(
      [
        [
          ({ program, args }: { program: string; args: string[] }) => program === "pnpm" && args.includes("vitest"),
          { stdout: VITEST_OK },
        ],
        [({ args }: { args: string[] }) => args[0] === "--version", { stdout: "deno 2.9.8\n" }],
        [() => true, { stdout: "" }],
      ],
      "/repo",
    );
    const g2Context = (typecheck: Record<string, unknown>) =>
      asDirectGateContext({
        root: "/repo",
        scanRoot: "/repo",
        baseSha: "1".repeat(40),
        stage: "pre-pr",
        leg: "local",
        host: hFallback.host,
        env: cleanAffectedEnv(),
        now: () => new Date(),
        tools: { tsrs: "0.20.1" },
        gateDeclarations: [],
        sourceFiles: ["src/a.ts"],
        testFiles: ["test/a.test.ts"],
        testArgvs: [],
        ...typecheck,
      });
    return { hFallback, g2Context };
  }

  test("runG2TypecheckAndTests refuses an absent typecheck command list without running a default command", async () => {
    const { hFallback, g2Context } = makeG2WithoutTestArgvs();
    const refusal = {
      gate: "G2",
      status: "fail",
      kind: "policy-refusal",
      reason: "G2: no typecheck command to run",
    };
    expect(await runG2TypecheckAndTests(g2Context({}))).toEqual(refusal);
    expect(hFallback.calls).toEqual([]);
  });

  test("runG2TypecheckAndTests runs the default full tests on empty testArgvs", async () => {
    const { hFallback, g2Context } = makeG2WithoutTestArgvs();
    const fallbackRes = await runG2TypecheckAndTests(
      g2Context({ typecheckCommands: [["pnpm", "exec", "tsrs", "--noEmit"]] }),
    );
    expect(fallbackRes.status).toBe("pass");
    expect(
      hFallback.calls.some((c: { args: string[] }) => c.args.includes("vitest") && c.args.includes("vitest.config.ts")),
    ).toBe(true);
  });

  test("runG2TypecheckAndTests reports failure when a secondary typecheck command or secondary test command exits non-zero", async () => {
    const hTc2Fail = responderHost(
      [
        [({ args }: { args: string[] }) => args.includes("bad.json"), { status: 1, stderr: "type error in bad" }],
        [() => true, { stdout: "" }],
      ],
      "/repo",
    );
    const tc2Res = await runG2TypecheckAndTests(
      asDirectGateContext({
        root: "/repo",
        scanRoot: "/repo",
        baseSha: "1".repeat(40),
        stage: "pre-pr",
        leg: "local",
        host: hTc2Fail.host,
        env: cleanAffectedEnv(),
        now: () => new Date(),
        tools: { tsrs: "0.20.1" },
        gateDeclarations: [],
        sourceFiles: ["src/a.ts"],
        testFiles: ["test/a.test.ts"],
        typecheckCommands: [
          ["pnpm", "exec", "tsrs", "--noEmit", "-p", "good.json"],
          ["pnpm", "exec", "tsrs", "--noEmit", "-p", "bad.json"],
        ],
      }),
    );
    expect(tc2Res.status).toBe("fail");
    expect(tc2Res.reason).toContain("type error in bad");

    const hTest2Fail = responderHost(
      [
        [({ args }: { args: string[] }) => args.includes("t2.test.ts"), { status: 1, stderr: "t2 failed" }],
        [({ args }: { args: string[] }) => args.includes("vitest"), { stdout: VITEST_OK }],
        [({ args }: { args: string[] }) => args[0] === "--version", { stdout: "deno 2.9.8\n" }],
        [() => true, { stdout: "" }],
      ],
      "/repo",
    );
    const test2Res = await runG2TypecheckAndTests(
      asDirectGateContext({
        root: "/repo",
        scanRoot: "/repo",
        baseSha: "1".repeat(40),
        stage: "pre-pr",
        leg: "local",
        host: hTest2Fail.host,
        env: cleanAffectedEnv(),
        now: () => new Date(),
        tools: { tsrs: "0.20.1" },
        gateDeclarations: [],
        sourceFiles: ["src/a.ts"],
        testFiles: ["test/a.test.ts"],
        typecheckCommands: [["pnpm", "exec", "tsrs", "--noEmit"]],
        testArgvs: [
          ["pnpm", "exec", "vitest", "run", "t1.test.ts"],
          ["pnpm", "exec", "vitest", "run", "t2.test.ts"],
        ],
      }),
    );
    expect(test2Res.status).toBe("fail");
    expect(test2Res.reason).toContain("t2 failed");
  });
});
