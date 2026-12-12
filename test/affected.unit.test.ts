import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";
import { runAffectedCommand } from "../src/affected/cli.ts";
import {
  buildForceFullRecord,
  classifyForceFullPath,
  collectFileForceFullTriggers,
  isIgnorableDocumentation,
  normalizeRepoPath,
} from "../src/affected/forceFull.ts";
import {
  collectBranchDiff,
  collectStagedDiff,
  type DiffCollection,
  parseNameStatusZ,
} from "../src/affected/gitDiff.ts";
import { type EvaluateChangeModelOptions, evaluateChangeModel } from "../src/affected/model.ts";
import { selectMutationFromChangeModel } from "../src/affected/mutationConsumer.ts";
import { canReuseSelectionModel, resolveRuntimeIdentity } from "../src/affected/runtimeIdentity.ts";
import type { AffectedProvider, AffectedReceiptBlock } from "../src/affected/types.ts";
import { loadConfig, type SupermanConfig } from "../src/config.ts";
import type { ExecHost } from "../src/exec.ts";
import { configTemplate } from "../src/templates/config.ts";
import { cleanAffectedEnv, gitIn } from "./support/affectedEnv.ts";
import { nodeHost, responderHost } from "./support/execHost.ts";

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function baseConfig(affected?: Record<string, unknown>): SupermanConfig {
  const parsed = JSON.parse(
    configTemplate({
      appId: 42,
      appSlug: "acme-agent",
      approver: "octo",
      repo: "acme/widgets",
      requiredChecks: [{ workflow: ".github/workflows/superman.yml", job: "gates", app: "github-actions" }],
    }),
  ) as Record<string, unknown>;
  if (affected) parsed.affected = affected;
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

describe("forceFull classification, normalization, ordering, and ignore precedence edge cases", () => {
  test("knowledge exceptions allow only Markdown, while protectedFields, custom policy dirs, path traversal, and case-insensitive globs force full", () => {
    const cfg = baseConfig({
      enabled: true,
      providers: ["glob"],
      typecheck: { mode: "verified-projects" },
      global: ["./Shared//Contract.json"],
      forceFull: ["Scripts//Custom.txt"],
      globs: [],
    });
    // Knowledge exceptions under wiki/ and .superman/vault/candidates/ apply ONLY to exact canonical lowercase Markdown files
    expect(classifyForceFullPath("wiki/architecture.md", cfg)).toBeUndefined();
    expect(classifyForceFullPath(".superman/vault/candidates/note.md", cfg)).toBeUndefined();

    // Non-Markdown files AND case aliases under wiki/ or .superman/vault/candidates/ do NOT bypass protected paths!
    const vaultProtectedCfg: SupermanConfig = {
      ...cfg,
      paths: { ...cfg.paths, protected: [...cfg.paths.protected, "wiki/**", ".superman/vault/**"] },
    };
    expect(classifyForceFullPath("wiki/architecture.md", vaultProtectedCfg)).toBeUndefined();
    expect(classifyForceFullPath(".superman/vault/candidates/note.md", vaultProtectedCfg)).toBeUndefined();
    expect(classifyForceFullPath(".SUPERMAN/vault/candidates/evil.md", cfg)).toMatchObject({
      group: "policy",
      file: ".SUPERMAN/vault/candidates/evil.md",
    });
    expect(classifyForceFullPath("wiki/note.MD", vaultProtectedCfg)).toMatchObject({
      group: "policy",
      file: "wiki/note.MD",
    });
    expect(classifyForceFullPath(".superman/vault/candidates/payload.json", vaultProtectedCfg)).toMatchObject({
      group: "policy",
      file: ".superman/vault/candidates/payload.json",
    });
    expect(classifyForceFullPath("wiki/script.ts", vaultProtectedCfg)).toMatchObject({
      group: "policy",
      file: "wiki/script.ts",
    });

    // Path normalization blocks dot-dot, repeated slashes, leading ././, backslashes, and escapes
    expect(normalizeRepoPath("././.moon//workspace.yml")).toBe(".moon/workspace.yml");
    expect(normalizeRepoPath("docs\\..\\.archgate\\adrs\\SUP-001.md")).toBe(".archgate/adrs/SUP-001.md");
    expect(classifyForceFullPath("docs/../.archgate/adrs/SUP-001.md", cfg)).toMatchObject({
      group: "policy",
      file: ".archgate/adrs/SUP-001.md",
    });
    expect(isIgnorableDocumentation("docs/../.archgate/adrs/SUP-001.md", cfg)).toBe(false);
    expect(classifyForceFullPath("././.moon/workspace.yml", cfg)).toMatchObject({
      group: "provider-global",
      file: ".moon/workspace.yml",
    });
    expect(classifyForceFullPath(".moon//workspace.yml", cfg)).toMatchObject({
      group: "provider-global",
      file: ".moon/workspace.yml",
    });
    expect(classifyForceFullPath("../outside.json", cfg)).toMatchObject({ group: "policy" });
    expect(classifyForceFullPath("/etc/passwd", cfg)).toMatchObject({ group: "policy" });

    // Case-insensitive + normalized matching for affected.global, affected.forceFull, and protectedFields
    expect(classifyForceFullPath("shared/contract.json", cfg)).toMatchObject({
      group: "provider-global",
      file: "shared/contract.json",
    });
    expect(classifyForceFullPath("scripts/custom.txt", cfg)).toMatchObject({
      group: "configured-force-full",
      file: "scripts/custom.txt",
    });

    // Custom protectedFields (case-insensitive) and custom paths.whyAdrs / paths.rules trigger policy
    const customPolicyCfg: SupermanConfig = {
      ...cfg,
      paths: {
        ...cfg.paths,
        whyAdrs: "architecture/decisions",
        rules: "governance/rules",
        protectedFields: [{ file: "./Custom//Manifest.json", pointers: ["/version"] }],
      },
    };
    expect(classifyForceFullPath("custom/manifest.json", customPolicyCfg)).toMatchObject({
      group: "policy",
      file: "custom/manifest.json",
    });
    expect(classifyForceFullPath("architecture/decisions/0001-design.md", customPolicyCfg)).toMatchObject({
      group: "policy",
      file: "architecture/decisions/0001-design.md",
    });
    expect(classifyForceFullPath("governance/rules/SUP-001.rules.ts", customPolicyCfg)).toMatchObject({
      group: "policy",
      file: "governance/rules/SUP-001.rules.ts",
    });

    // Renamed file whose oldPath was protected triggers force-full
    const triggers = collectFileForceFullTriggers(
      [{ status: "R", oldPath: ".archgate/adrs/SUP-001.md", path: "notes/moved.md" }],
      cfg,
    );
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({ group: "policy", file: ".archgate/adrs/SUP-001.md" });

    // Default ignore applies when config.affected is absent
    expect(isIgnorableDocumentation("docs/guide.md", baseConfig())).toBe(true);
    expect(isIgnorableDocumentation("src/code.ts", baseConfig())).toBe(false);
  });

  test("buildForceFullRecord deduplicates and sorts deterministically by group precedence, file, provider, and reason", () => {
    expect(buildForceFullRecord([])).toBeNull();
    const record = buildForceFullRecord([
      { group: "unclaimed", file: "b.ts", reason: "r2" },
      { group: "unclaimed", file: "a.ts", reason: "r1" },
      { group: "unclaimed", file: "a.ts", reason: "r1" },
      { group: "provider-error", provider: "z", reason: "err-z" },
      { group: "provider-error", provider: "a", reason: "err-b" },
      { group: "provider-error", provider: "a", reason: "err-a" },
      { group: "shallow-clone", reason: "no merge-base" },
    ]);
    expect(record?.group).toBe("shallow-clone");
    expect(record?.triggers).toEqual([
      { group: "shallow-clone", reason: "no merge-base" },
      { group: "provider-error", provider: "a", reason: "err-a" },
      { group: "provider-error", provider: "a", reason: "err-b" },
      { group: "provider-error", provider: "z", reason: "err-z" },
      { group: "unclaimed", file: "a.ts", reason: "r1" },
      { group: "unclaimed", file: "b.ts", reason: "r2" },
    ]);
  });
});

describe("parseNameStatusZ and gitDiff env/revision/fail-closed behavior", () => {
  test("parses renames, copies, deletions, additions, modifications, type changes, and sorts deterministically", () => {
    const raw = [
      "R085",
      "src/old.ts",
      "src/new.ts",
      "C100",
      "src/base.ts",
      "src/new.ts",
      "D",
      "src/deleted.ts",
      "T",
      "src/deleted.ts",
      "M",
      "src/a.ts",
      "",
    ].join("\0");
    expect(parseNameStatusZ(raw)).toEqual([
      { path: "src/a.ts", status: "M" },
      { path: "src/deleted.ts", status: "D" },
      { path: "src/deleted.ts", status: "T" },
      { oldPath: "src/base.ts", path: "src/new.ts", status: "C" },
      { oldPath: "src/old.ts", path: "src/new.ts", status: "R" },
    ]);
  });

  test("runGit preserves process.env when target.env is omitted (never wipes PATH under real Deno)", async () => {
    const seenEnvs: (Record<string, string> | undefined)[] = [];
    const encoder = new TextEncoder();
    const sha = "a".repeat(40);
    const spyHost: ExecHost = {
      Command: class {
        private readonly args: string[];
        constructor(_program: string, opts: { args: string[]; env?: Record<string, string> }) {
          this.args = opts.args;
          seenEnvs.push(opts.env);
        }
        spawn() {
          const out =
            this.args[0] === "ls-files"
              ? `100644 ${sha} 0\tapps/a.ts\0`
              : this.args[0] === "ls-tree"
                ? `100644 blob ${sha}\tapps/a.ts\0`
                : this.args[0] === "diff"
                  ? "M\0apps/a.ts\0"
                  : `${sha}\n`;
          const bytes = encoder.encode(out);
          return {
            pid: 1,
            stdout: new ReadableStream({
              start(controller: ReadableStreamDefaultController<Uint8Array>) {
                controller.enqueue(bytes);
                controller.close();
              },
            }),
            stderr: new ReadableStream({
              start(controller: ReadableStreamDefaultController<Uint8Array>) {
                controller.close();
              },
            }),
            status: Promise.resolve({ code: 0, signal: null }),
            kill() {},
          };
        }
      } as unknown as ExecHost["Command"],
      kill() {},
      cwd: () => "/repo",
    };

    const staged = await collectStagedDiff("/repo", { host: spyHost });
    expect(staged.ok).toBe(true);
    expect(seenEnvs.length).toBeGreaterThan(0);
    for (const captured of seenEnvs) {
      expect(captured?.PATH).toBe(process.env.PATH);
    }
  });

  test("collectStagedDiff and collectBranchDiff fail closed on git errors instead of returning empty arrays or falling back from M to H", async () => {
    const shaB = "b".repeat(40);
    const shaH = "c".repeat(40);
    const shaM = "d".repeat(40);
    const treeOut = `100644 blob ${shaB}\tapps/a.ts\0`;

    // 1. collectStagedDiff fails when git diff --cached fails
    const diffFail = responderHost(
      [
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/x-01\n" }],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${shaB}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { status: 128, stderr: "corrupt index" }],
        [({ args }: { args: string[] }) => args[0] === "ls-files", { stdout: `100644 ${shaB} 0\tapps/a.ts\0` }],
      ],
      "/repo",
    );
    const stagedDiffErr = await collectStagedDiff("/repo", { host: diffFail.host, env: cleanAffectedEnv() });
    expect(stagedDiffErr.ok).toBe(false);
    if (!stagedDiffErr.ok) expect(stagedDiffErr.error).toContain("corrupt index");

    // 2. collectStagedDiff fails when ls-files -s fails
    const lsStagedFail = responderHost(
      [
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/x-01\n" }],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${shaB}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "" }],
        [({ args }: { args: string[] }) => args[0] === "ls-files", { status: 128, stderr: "index unreadable" }],
        [({ args }: { args: string[] }) => args[0] === "ls-tree", { stdout: treeOut }],
      ],
      "/repo",
    );
    const stagedLsErr = await collectStagedDiff("/repo", { host: lsStagedFail.host, env: cleanAffectedEnv() });
    expect(stagedLsErr).toEqual({ ok: false, error: "cannot list staged index objects" });

    // 3. collectStagedDiff fails when ls-tree for HEAD fails
    const headTreeFail = responderHost(
      [
        [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/x-01\n" }],
        [({ args }: { args: string[] }) => args[0] === "rev-parse", { stdout: `${shaB}\n` }],
        [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "" }],
        [({ args }: { args: string[] }) => args[0] === "ls-files", { stdout: `100644 ${shaB} 0\tapps/a.ts\0` }],
        [({ args }: { args: string[] }) => args[0] === "ls-tree", { status: 128, stderr: "bad head tree" }],
      ],
      "/repo",
    );
    const stagedTreeErr = await collectStagedDiff("/repo", { host: headTreeFail.host, env: cleanAffectedEnv() });
    expect(stagedTreeErr.ok).toBe(false);

    // 4. collectBranchDiff fails when ls-tree fails for base, head, or evaluated M (never falls back M -> H)
    for (const badRev of [shaB, shaH, shaM]) {
      const treeFail = responderHost(
        [
          [({ args }: { args: string[] }) => args[0] === "symbolic-ref", { stdout: "ticket/x-01\n" }],
          [({ args }: { args: string[] }) => args[0] === "merge-base", { stdout: `${shaB}\n` }],
          [({ args }: { args: string[] }) => args[0] === "diff", { stdout: "M\0apps/a.ts\0" }],
          [
            ({ args }: { args: string[] }) => args[0] === "ls-tree" && args[3] === badRev,
            { status: 128, stderr: `missing tree ${badRev}` },
          ],
          [({ args }: { args: string[] }) => args[0] === "ls-tree", { stdout: treeOut }],
        ],
        "/repo",
      );
      const res = await collectBranchDiff({
        root: "/repo",
        baseSha: shaB,
        headSha: shaH,
        evaluatedSha: shaM,
        branch: "ticket/x-01",
        baseBranch: "main",
        target: { host: treeFail.host, env: cleanAffectedEnv() },
      });
      expect(res.ok, `expected fail-closed for ${badRev}`).toBe(false);
    }
  });

  test("explicit --base overrides GITHUB_EVENT_PATH base.sha, empty-string env vars fall through, and evaluatedFiles comes from M", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-hbm-env-"));
    dirs.push(cwd);
    gitIn(cwd, "init", "-b", "main");
    writeFileSync(join(cwd, "a.ts"), "export const a = 1;\n");
    gitIn(cwd, "add", "-A");
    gitIn(cwd, "commit", "-m", "root");
    const rootSha = gitIn(cwd, "rev-parse", "HEAD");

    // Branch H changes only a.ts
    gitIn(cwd, "checkout", "-b", "ticket/demo-08");
    writeFileSync(join(cwd, "a.ts"), "export const a = 2;\n");
    gitIn(cwd, "add", "a.ts");
    gitIn(cwd, "commit", "-m", "pr head");
    const headH = gitIn(cwd, "rev-parse", "HEAD");

    // Base B adds .deno-version (absent in H, present in M!)
    gitIn(cwd, "checkout", "main");
    writeFileSync(join(cwd, ".deno-version"), "2.9.8\n");
    gitIn(cwd, "add", ".deno-version");
    gitIn(cwd, "commit", "-m", "add deno-version on main");
    const baseB = gitIn(cwd, "rev-parse", "HEAD");

    // Merge commit M = merge(B, H)
    gitIn(cwd, "checkout", "--detach", baseB);
    gitIn(cwd, "merge", "--no-ff", headH, "-m", "synthetic M");
    const mergeM = gitIn(cwd, "rev-parse", "HEAD");

    const eventPath = join(cwd, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          head: { sha: headH, ref: "" },
          base: { sha: rootSha, ref: "main" },
        },
      }),
    );

    // 1. Explicit baseRef = baseB MUST win over eventPath's base.sha (rootSha)!
    //    AND empty HEAD_REF="" / GITHUB_HEAD_REF="" must fall through cleanly;
    //    AND evaluatedFiles must come from M (containing .deno-version) even though H does not have it!
    const env = cleanAffectedEnv({
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: eventPath,
      HEAD_REF: "",
      GITHUB_HEAD_REF: "",
    });
    const res = await collectBranchDiff({
      root: cwd,
      baseRef: baseB,
      baseBranch: "main",
      target: { host: nodeHost(), env },
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.diff.base).toBe(baseB);
      expect(res.diff.head).toBe(headH);
      expect(res.diff.evaluatedSha).toBe(mergeM);
      expect(res.diff.candidateFiles).not.toContain(".deno-version");
      expect(res.diff.evaluatedFiles).toContain(".deno-version");

      // And evaluateChangeModel feeds M's evaluatedFiles into resolveRuntimeIdentity!
      const model = await evaluateChangeModel({
        root: cwd,
        config: baseConfig({
          enabled: true,
          providers: ["glob"],
          typecheck: { mode: "verified-projects" },
          globs: [{ match: "a.ts", target: "a", test: ["pnpm", "exec", "vitest", "run", "a"] }],
        }),
        diff: res.diff,
      });
      expect(model.runtimeIdentity.inputHashes.runtimeVersion).toMatch(/^sha256-[a-f0-9]{64}$/u);
    }

    // 2. Empty-string env vars on detached-HEAD push fall through to GITHUB_REF
    const pushEnv = cleanAffectedEnv({
      GITHUB_EVENT_NAME: "push",
      HEAD_REF: "",
      GITHUB_HEAD_REF: "",
      GITHUB_REF_NAME: "",
      GITHUB_REF: "refs/heads/main",
    });
    const pushRes = await collectBranchDiff({
      root: cwd,
      baseRef: rootSha,
      baseBranch: "main",
      target: { host: nodeHost(), env: pushEnv },
    });
    expect(pushRes.ok).toBe(true);
    if (pushRes.ok) {
      expect(pushRes.diff.branch).toBe("main");
      expect(pushRes.diff.baseBranchPush).toBe(true);
    }
  });

  test("handles unborn repo staged diff, malformed GITHUB_EVENT_PATH, and diff command errors cleanly", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "superman-unborn-"));
    dirs.push(cwd);
    gitIn(cwd, "init", "-b", "main");
    const cfg = baseConfig({
      enabled: true,
      providers: ["glob"],
      typecheck: { mode: "verified-projects" },
      globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
    });
    writeFileSync(join(cwd, "superman.config.json"), `${JSON.stringify(cfg, null, 2)}\n`);
    mkdirSync(join(cwd, "apps"), { recursive: true });
    writeFileSync(join(cwd, "apps/hello.ts"), "export const h = 1;\n");
    gitIn(cwd, "add", "apps/hello.ts");

    const staged = await runAffectedCommand(["--staged", "--json"], {
      cwd,
      host: nodeHost(),
      env: cleanAffectedEnv(),
    });
    expect(staged.code, staged.stderr).toBe(0);
    const stagedModel = JSON.parse(staged.stdout) as AffectedReceiptBlock;
    expect(stagedModel.base).toBe("UNBORN");
    expect(stagedModel.head).toBe("STAGED");
    expect(stagedModel.changedFiles).toEqual([{ path: "apps/hello.ts", status: "A" }]);

    // Malformed GITHUB_EVENT_PATH + failing git diff yields shallow-clone fallback instead of throwing
    const sha = "a".repeat(40);
    const { host } = responderHost(
      [
        [
          ({ program, args }: { program: string; args: string[] }) =>
            program === "git" && args[1] === "--show-toplevel",
          { stdout: `${cwd}\n` },
        ],
        [
          ({ program, args }: { program: string; args: string[] }) => program === "git" && args[0] === "rev-parse",
          { stdout: `${sha}\n` },
        ],
        [
          ({ program, args }: { program: string; args: string[] }) => program === "git" && args[0] === "symbolic-ref",
          { stdout: "ticket/x-01\n" },
        ],
        [
          ({ program, args }: { program: string; args: string[] }) => program === "git" && args[0] === "merge-base",
          { stdout: `${sha}\n` },
        ],
        [
          ({ program, args }: { program: string; args: string[] }) => program === "git" && args[0] === "diff",
          { status: 128, stderr: "corrupt object" },
        ],
        [
          ({ program, args }: { program: string; args: string[] }) => program === "git" && args[0] === "ls-tree",
          { stdout: `100644 blob ${sha}\tapps/hello.ts\0` },
        ],
      ],
      cwd,
    );
    const badEventRes = await runAffectedCommand(["--base", sha], {
      cwd,
      host,
      env: cleanAffectedEnv({ GITHUB_EVENT_NAME: "pull_request", GITHUB_EVENT_PATH: "/nonexistent/event.json" }),
    });
    expect(badEventRes.code, badEventRes.stderr).toBe(0);
    expect(badEventRes.stdout).toContain("forceFull: group=shallow-clone");
    expect(badEventRes.stdout).toContain("corrupt object");

    // Non-repo returns exit 2 cleanly
    const { host: nonRepoHost } = responderHost([[() => true, { status: 128, stderr: "not a git repo" }]], cwd);
    const nonRepo = await runAffectedCommand(["--staged"], {
      cwd: "/nonexistent",
      host: nonRepoHost,
      env: cleanAffectedEnv(),
    });
    expect(nonRepo.code).toBe(2);
    expect(nonRepo.stderr).toContain("not a Git repository");
  });
});

describe("runtimeIdentity, provider safety, evaluateChangeModel, and mutationConsumer regressions", () => {
  test("resolveRuntimeIdentity derives form from host.build.standalone and never leaks Deno compat version as nodeToolHostVersion", async () => {
    const standaloneHost = {
      ...nodeHost(),
      build: { standalone: true },
    };
    const compiledRt = await resolveRuntimeIdentity({
      evaluatedFiles: [".deno-version", "deno.json"],
      readContent: async (file: string) => (file === ".deno-version" ? "2.9.8\n" : undefined),
      host: standaloneHost,
      overrides: {
        engine: "deno",
        version: "2.9.8",
        channel: "stable",
        extraInputHashes: { customAsset: "sha256-123" },
      },
    });
    expect(compiledRt.engine).toBe("deno");
    expect(compiledRt.form).toBe("compiled");
    expect(compiledRt.nodeToolHostVersion).toBeUndefined();
    expect(compiledRt.inputHashes.customAsset).toBe("sha256-123");
    expect(compiledRt.inputHashes.config).toMatch(/^sha256-/u);

    const explicitNodeRt = await resolveRuntimeIdentity({
      evaluatedFiles: [],
      readContent: async (_file: string) => undefined,
      overrides: { engine: "deno", version: "2.9.8", nodeToolHostVersion: "26.0.0" },
    });
    expect(explicitNodeRt.form).toBe("source");
    expect(explicitNodeRt.nodeToolHostVersion).toBe("26.0.0");

    const cfg = baseConfig({
      enabled: true,
      providers: ["glob"],
      typecheck: { mode: "verified-projects" },
      globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
    });
    const baseModel = await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff: makeDiff({ changedFiles: [{ path: "apps/a/index.ts", status: "M" }] }),
      runtimeOverrides: { engine: "deno", version: "2.9.8", channel: "stable", form: "source" },
    });

    expect(canReuseSelectionModel(baseModel, { ...baseModel, base: "3".repeat(40) }).reasons).toContain(
      "base or head revision changed",
    );
    expect(canReuseSelectionModel(baseModel, { ...baseModel, head: "5".repeat(40) }).reasons).toContain(
      "base or head revision changed",
    );
    expect(canReuseSelectionModel(baseModel, { ...baseModel, evaluatedSha: "4".repeat(40) }).reasons).toContain(
      "evaluated snapshot revision changed",
    );
    expect(
      canReuseSelectionModel(baseModel, { ...baseModel, snapshotHash: `sha256-${"f".repeat(64)}` }).reasons,
    ).toContain("checked input snapshot hash changed");
    expect(
      canReuseSelectionModel(baseModel, { ...baseModel, modelHash: `sha256-${"e".repeat(64)}` }).reasons,
    ).toContain("change model configuration or provider set changed");
    expect(
      canReuseSelectionModel(baseModel, {
        ...baseModel,
        safetyLedger: { state: "quarantined", selectionMissRate: 0.1, cacheQuarantines: ["G2"] },
      }).reasons,
    ).toContain("safety ledger state is quarantined");
  });

  test("vacuous-truth verified typecheck bypass, command-less targets, cli-process scoping, link provider preference, empty error fallbacks, and duplicate projects", async () => {
    // 1. Verified provider returning targets: [] with non-empty claimed MUST emit typecheckFallback (no vacuous-truth bypass!)
    const vacuousProvider: AffectedProvider = {
      id: "vacuous",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [],
          claimed: ["apps/a/index.ts"],
          precision: "project",
          confidence: "exact",
          typecheckGraph: { status: "verified", reason: "claimed ok" },
        };
      },
    };
    const vacuousModel = await evaluateChangeModel({
      root: "/repo",
      config: baseConfig({
        enabled: true,
        providers: ["glob"],
        typecheck: { mode: "verified-projects" },
        globs: [{ match: "apps/a/**", target: "a-tests", test: ["pnpm", "exec", "vitest", "run", "apps/a"] }],
      }),
      diff: makeDiff({ changedFiles: [{ path: "apps/a/index.ts", status: "M" }] }),
      providers: [vacuousProvider],
    });
    expect(vacuousModel.mode).toBe("affected");
    expect(vacuousModel.typecheckFallback).not.toBeNull();
    expect(vacuousModel.typecheckFallback?.reason).toContain("without emitting any typecheck target");

    // 2. Unresolved affected.links stub (commands: {}) and command-less glob rule emit unknown-ownership force-full
    const stubModel = await evaluateChangeModel({
      root: "/repo",
      config: baseConfig({
        enabled: true,
        providers: ["glob"],
        typecheck: { mode: "verified-projects" },
        links: [{ from: "skills/ship/**", to: ["external:unregistered"] }],
        globs: [],
      }),
      diff: makeDiff({
        changedFiles: [{ path: "skills/ship/SKILL.md", status: "M" }],
        baseFiles: ["skills/ship/SKILL.md"],
        candidateFiles: ["skills/ship/SKILL.md"],
        evaluatedFiles: ["skills/ship/SKILL.md"],
      }),
    });
    expect(stubModel.mode).toBe("full");
    expect(stubModel.forceFull?.group).toBe("unknown-ownership");
    expect(stubModel.forceFull?.reason).toContain("external:unregistered");

    // 3. When a real provider supplies commands for the linked target, merging prefers the matching provider over glob stub!
    const zetaProvider: AffectedProvider = {
      id: "zeta",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            {
              id: "catalog",
              files: ["skills/ship/SKILL.md"],
              commands: { test: ["pnpm", "exec", "vitest", "run", "test/catalog.test.ts"] },
              reasons: ["skills/ship/SKILL.md → zeta:catalog (provider)"],
            },
          ],
          claimed: ["skills/ship/SKILL.md"],
          precision: "package",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "" },
        };
      },
    };
    const linkedResolved = await evaluateChangeModel({
      root: "/repo",
      config: baseConfig({
        enabled: true,
        providers: ["glob"],
        typecheck: { mode: "verified-projects" },
        links: [{ from: "skills/ship/**", to: ["zeta:catalog"] }],
        globs: [],
      }),
      diff: makeDiff({
        changedFiles: [{ path: "skills/ship/SKILL.md", status: "M" }],
        baseFiles: ["skills/ship/SKILL.md"],
        candidateFiles: ["skills/ship/SKILL.md"],
        evaluatedFiles: ["skills/ship/SKILL.md"],
      }),
      providers: [zetaProvider],
    });
    expect(linkedResolved.mode).toBe("affected");
    expect(linkedResolved.targets).toHaveLength(1);
    expect(linkedResolved.targets[0]?.id).toBe("zeta:catalog");
    expect(linkedResolved.targets[0]?.provider).toBe("zeta");
    // Empty unavailable reason from zeta falls back to a non-empty schema-valid reason
    expect(linkedResolved.typecheckFallback?.reason.length).toBeGreaterThan(0);

    // 4. Default cli-process rule does NOT claim unowned files outside src/**, AND explicit sourceDependencies works for schema/**!
    const cliOutsideSrc = await evaluateChangeModel({
      root: "/repo",
      config: baseConfig({
        enabled: true,
        providers: ["glob"],
        typecheck: { mode: "verified-projects" },
        globs: [
          {
            match: "test/cli.process.test.ts",
            target: "cli-e2e",
            kind: "cli-process",
            test: ["pnpm", "exec", "vitest", "run", "test/cli.process.test.ts"],
          },
        ],
      }),
      diff: makeDiff({
        changedFiles: [{ path: "unowned/script.ts", status: "M" }],
        baseFiles: ["unowned/script.ts", "test/cli.process.test.ts"],
        candidateFiles: ["unowned/script.ts", "test/cli.process.test.ts"],
        evaluatedFiles: ["unowned/script.ts", "test/cli.process.test.ts"],
      }),
    });
    expect(cliOutsideSrc.mode).toBe("full");
    expect(cliOutsideSrc.forceFull?.group).toBe("unclaimed");
    expect(cliOutsideSrc.forceFull?.file).toBe("unowned/script.ts");
    expect(cliOutsideSrc.targets).toEqual([]);

    const cliSchemaDep = await evaluateChangeModel({
      root: "/repo",
      config: baseConfig({
        enabled: true,
        providers: ["glob"],
        typecheck: { mode: "verified-projects" },
        globs: [
          {
            match: "test/cli.process.test.ts",
            target: "cli-schema",
            kind: "cli-process",
            sourceDependencies: ["schema/**"],
            test: ["pnpm", "exec", "vitest", "run", "test/cli.process.test.ts"],
          },
        ],
      }),
      diff: makeDiff({
        changedFiles: [{ path: "schema/receipt.v1.json", status: "M" }],
        baseFiles: ["schema/receipt.v1.json", "test/cli.process.test.ts"],
        candidateFiles: ["schema/receipt.v1.json", "test/cli.process.test.ts"],
        evaluatedFiles: ["schema/receipt.v1.json", "test/cli.process.test.ts"],
      }),
    });
    expect(cliSchemaDep.mode).toBe("affected");
    expect(cliSchemaDep.targets.map((t: { id: string }) => t.id)).toEqual(["glob:cli-schema"]);

    // 5. Omitted config.affected triggers affected-disabled
    const omittedAffected = await evaluateChangeModel({
      root: "/repo",
      config: baseConfig(),
      diff: makeDiff({ changedFiles: [{ path: "apps/a/index.ts", status: "M" }] }),
    });
    expect(omittedAffected.mode).toBe("full");
    expect(omittedAffected.forceFull?.group).toBe("affected-disabled");

    // 6. Empty Error("") message from provider defaults to non-empty schema-valid string
    const emptyErrProvider: AffectedProvider = {
      id: "empty-err",
      async detect() {
        throw new Error("");
      },
      async affected() {
        throw new Error("");
      },
    };
    const emptyErrModel = await evaluateChangeModel({
      root: "/repo",
      config: baseConfig({ enabled: true, providers: ["glob"], typecheck: { mode: "verified-projects" }, globs: [] }),
      diff: makeDiff(),
      providers: [emptyErrProvider],
    });
    expect(emptyErrModel.providers[0]?.error?.length).toBeGreaterThan(0);

    // 7. Duplicate project.id rejected by validateProjectGraph
    const dupProjModel = await evaluateChangeModel({
      root: "/repo",
      config: baseConfig({
        enabled: true,
        providers: "auto",
        typecheck: {
          mode: "verified-projects",
          projects: [
            { id: "dup", root: "apps/a", match: ["apps/a/**"], command: ["pnpm", "exec", "tsrs", "--noEmit"] },
            { id: "dup", root: "apps/b", match: ["apps/b/**"], command: ["pnpm", "exec", "tsrs", "--noEmit"] },
          ],
        },
        globs: [{ match: "apps/a/**", target: "a", test: ["pnpm", "exec", "vitest", "run", "apps/a"] }],
      }),
      diff: makeDiff({ changedFiles: [{ path: "apps/a/index.ts", status: "M" }] }),
    });
    expect(dupProjModel.typecheckFallback?.reason).toContain("duplicate compiler project id: dup");
  });

  test("evaluateChangeModel covers nightly, affectedRequested=false, affected.enabled=false, shared target merge, missing verified argv, and malformed bootstrap.json", async () => {
    const cfg = baseConfig({
      enabled: true,
      providers: ["glob"],
      typecheck: { mode: "verified-projects" },
      globs: [{ match: "apps/**", target: "apps", test: ["pnpm", "exec", "vitest", "run", "apps"] }],
    });

    const nightly = await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff: makeDiff({
        changedFiles: [{ path: "apps/a/index.ts", status: "M" }],
        readContent: async (p: string) => (p === ".superman/ci/bootstrap.json" ? "{malformed" : undefined),
      }),
      stage: "nightly",
    });
    expect(nightly.mode).toBe("full");
    expect(nightly.execution.cacheReuseAllowed).toBe(false);
    expect(nightly.execution.uncachedFullRequired).toBe(true);
    expect(nightly.criticalAcceptance.cases).toEqual([]);

    const notRequested = await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff: makeDiff({ changedFiles: [{ path: "apps/a/index.ts", status: "M" }] }),
      stage: "pre-pr",
      affectedRequested: false,
    });
    expect(notRequested.mode).toBe("full");
    expect(notRequested.forceFull?.group).toBe("affected-disabled");

    const disabledCfg = baseConfig({
      enabled: false,
      providers: ["glob"],
      typecheck: { mode: "verified-projects" },
      globs: [],
    });
    const disabled = await evaluateChangeModel({
      root: "/repo",
      config: disabledCfg,
      diff: makeDiff({ candidateFiles: [], evaluatedFiles: [] }),
    });
    expect(disabled.mode).toBe("full");
    expect(disabled.forceFull?.reason).toContain("affected.enabled is false");

    const p1: AffectedProvider = {
      id: "p1",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            {
              id: "shared:pkg",
              kind: "ordinary",
              files: ["apps/a/index.ts"],
              commands: { test: ["pnpm", "exec", "vitest", "run", "a"] },
              reasons: ["r1"],
              runtimeAssets: ["skills/a.md"],
            },
          ],
          claimed: ["apps/a/index.ts"],
          precision: "package",
          confidence: "exact",
          typecheckGraph: { status: "verified", reason: "ok" },
        };
      },
    };
    const p2: AffectedProvider = {
      id: "p2",
      async detect() {
        return true;
      },
      async affected() {
        return {
          targets: [
            {
              id: "shared:pkg",
              kind: "cli-process",
              files: ["apps/a/other.ts"],
              commands: {},
              reasons: ["r2"],
              nonImportInputs: ["schema/x.json"],
            },
          ],
          claimed: ["apps/a/index.ts"],
          precision: "package",
          confidence: "exact",
          typecheckGraph: { status: "unavailable", reason: "no graph" },
        };
      },
    };
    const opts: EvaluateChangeModelOptions = {
      root: "/repo",
      config: baseConfig({ enabled: true, providers: ["glob"], typecheck: { mode: "verified-projects" }, globs: [] }),
      diff: makeDiff({ changedFiles: [{ path: "apps/a/index.ts", status: "M" }] }),
      providers: [p1, p2],
      safetyLedger: { state: "on", selectionMissRate: 0, cacheQuarantines: ["G2"] },
    };
    const merged = await evaluateChangeModel(opts);
    expect(merged.mode).toBe("affected");
    expect(merged.execution.cacheReuseAllowed).toBe(false);
    expect(merged.targets).toHaveLength(1);
    expect(merged.targets[0]?.kind).toBe("cli-process");
    expect(merged.targets[0]?.reasons).toEqual(["r1", "r2"]);
    expect(merged.targets[0]?.runtimeAssets).toEqual(["skills/a.md"]);
    expect(merged.targets[0]?.nonImportInputs).toEqual(["schema/x.json"]);
    expect(merged.typecheckFallback?.reason).toContain("without explicit typecheck argv");

    const stringThrow: AffectedProvider = {
      id: "str-err",
      async detect() {
        throw "raw string boom";
      },
      async affected() {
        throw "unreachable";
      },
    };
    const errModel = await evaluateChangeModel({
      ...opts,
      providers: [stringThrow],
    });
    expect(errModel.forceFull?.group).toBe("provider-error");
    expect(errModel.forceFull?.reason).toContain("raw string boom");
  });

  test("selectMutationFromChangeModel broadens on ALL forceFull groups & secondary triggers, treats .gitignore as broadening, and follows deleted/renamed reverse dependents", async () => {
    const cfg = baseConfig({
      enabled: true,
      providers: ["glob"],
      typecheck: { mode: "verified-projects" },
      globs: [{ match: "src/**", target: "src", test: ["pnpm", "exec", "vitest", "run", "test"] }],
    });
    const baseModel = await evaluateChangeModel({
      root: "/repo",
      config: cfg,
      diff: makeDiff({ changedFiles: [] }),
    });

    // 1. Secondary trigger inside model.forceFull.triggers[] broadens even when primary is affected-disabled
    const secondaryGroups: readonly {
      group:
        | "policy"
        | "deno-runtime"
        | "lock-toolchain"
        | "root-build"
        | "provider-global"
        | "configured-force-full"
        | "unknown-ownership"
        | "shallow-clone"
        | "provider-error"
        | "safety-ledger"
        | "unclaimed";
      expectedReason: string;
    }[] = [
      { group: "policy", expectedReason: "policy-change" },
      { group: "deno-runtime", expectedReason: "runtime-change" },
      { group: "lock-toolchain", expectedReason: "dependency-change" },
      { group: "root-build", expectedReason: "policy-change" },
      { group: "provider-global", expectedReason: "policy-change" },
      { group: "configured-force-full", expectedReason: "policy-change" },
      { group: "unknown-ownership", expectedReason: "unknown-impact" },
      { group: "shallow-clone", expectedReason: "unknown-impact" },
      { group: "provider-error", expectedReason: "unknown-impact" },
      { group: "safety-ledger", expectedReason: "unknown-impact" },
      { group: "unclaimed", expectedReason: "unknown-impact" },
    ];
    for (const item of secondaryGroups) {
      const withTriggers: AffectedReceiptBlock = {
        ...baseModel,
        mode: "full",
        forceFull: {
          group: "affected-disabled",
          reason: "disabled",
          triggers: [
            { group: "affected-disabled", reason: "disabled" },
            { group: item.group, reason: `triggered ${item.group}` },
          ],
        },
      };
      const plan = selectMutationFromChangeModel(withTriggers, {
        lane: "normal",
        baseFiles: ["src/a.ts", "src/b.ts"],
        candidateFiles: ["src/a.ts", "src/b.ts"],
        productScope: ["src/**/*.ts"],
      });
      expect(plan.broadened, item.group).toBe(true);
      expect(plan.broadenedReasons, item.group).toContain(item.expectedReason);
      expect(plan.existingFiles, item.group).toEqual(["src/a.ts", "src/b.ts"]);
    }

    // 2. .gitignore is NOT dismissed as non-executable documentation!
    const gitignoreModel: AffectedReceiptBlock = {
      ...baseModel,
      changedFiles: [{ path: ".gitignore", status: "M" }],
    };
    const gitignorePlan = selectMutationFromChangeModel(gitignoreModel, {
      lane: "normal",
      baseFiles: ["src/a.ts", "src/b.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts"],
      productScope: ["src/**/*.ts"],
    });
    expect(gitignorePlan.broadened).toBe(true);
    expect(gitignorePlan.categories).not.toContain("non-executable");

    // 3. Deleted or renamed base source file still selects surviving reverse dependents!
    const deletedModel: AffectedReceiptBlock = {
      ...baseModel,
      changedFiles: [{ path: "src/deleted.ts", status: "D" }],
    };
    const deletedPlan = selectMutationFromChangeModel(deletedModel, {
      lane: "normal",
      baseFiles: ["src/deleted.ts", "src/consumer.ts", "src/untouched.ts"],
      candidateFiles: ["src/consumer.ts", "src/untouched.ts"],
      productScope: ["src/**/*.ts"],
      reverseImportGraph: { "src/deleted.ts": ["src/consumer.ts"] },
    });
    expect(deletedPlan.broadened).toBe(false);
    expect(deletedPlan.removedFiles).toEqual(["src/deleted.ts"]);
    expect(deletedPlan.existingFiles).toEqual(["src/consumer.ts"]);
    expect(
      deletedPlan.selectionReasons.some((r: string) => r.includes("src/consumer.ts") && r.includes("reverse-import")),
    ).toBe(true);

    // 4. Reverse import graph + criticalModules + broad lane + bad/valid project configs, every change claimed
    const richModel = await evaluateChangeModel({
      root: "/repo",
      config: baseConfig({
        enabled: true,
        providers: ["glob"],
        typecheck: { mode: "verified-projects" },
        globs: [
          { match: "src/**", target: "src", test: ["pnpm", "exec", "vitest", "run", "test"] },
          { match: "test/**", target: "tests", test: ["pnpm", "exec", "vitest", "run", "test"] },
        ],
      }),
      diff: makeDiff({
        changedFiles: [
          { path: "src/a.ts", status: "M" },
          { path: "test/crit.test.ts", status: "M" },
          { path: "docs/guide.md", status: "M" },
        ],
      }),
    });
    const richPlan = selectMutationFromChangeModel(richModel, {
      lane: "normal",
      baseFiles: ["src/a.ts", "src/b.ts", "src/crit.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts", "src/crit.ts"],
      productScope: ["src/**/*.ts"],
      reverseImportGraph: { "src/a.ts": ["src/b.ts"] },
      criticalModules: [{ module: "src/crit.ts", case: "test/crit.test.ts" }],
      functionNarrowingProof: { proved: false, reason: "manual proof withheld" },
    });
    expect(richPlan.broadened).toBe(false);
    expect(richPlan.existingFiles).toEqual(["src/a.ts", "src/b.ts", "src/crit.ts"]);
    expect(richPlan.functionNarrowingReason).toBe("manual proof withheld");
    expect(richPlan.selectionReasons.some((r: string) => r.includes("reverse-import"))).toBe(true);

    const broadPlan = selectMutationFromChangeModel(richModel, {
      lane: "broad",
      baseFiles: ["src/a.ts", "src/b.ts"],
      candidateFiles: ["src/a.ts", "src/b.ts"],
      productScope: ["src/**/*.ts"],
      functionNarrowingProof: { proved: true },
    });
    expect(broadPlan.existingFiles).toEqual(["src/a.ts", "src/b.ts"]);
    expect(broadPlan.functionNarrowingApplied).toBe(false);

    const badProjectModel = await evaluateChangeModel({
      root: "/repo",
      config: baseConfig({
        enabled: true,
        providers: "auto",
        typecheck: {
          mode: "verified-projects",
          projects: [{ id: "empty", root: "apps/e", match: ["apps/e/**"], command: [] }],
        },
        globs: [{ match: "apps/e/**", target: "e", test: ["pnpm", "exec", "vitest", "run", "apps/e"] }],
      }),
      diff: makeDiff({ changedFiles: [{ path: "apps/e/a.ts", status: "M" }] }),
    });
    expect(badProjectModel.typecheckFallback?.reason).toContain("missing explicit typecheck argv");

    const tmp = mkdtempSync(join(tmpdir(), "superman-proj-cfg-"));
    dirs.push(tmp);
    const fullCfg = baseConfig({
      enabled: true,
      providers: "auto",
      typecheck: {
        mode: "verified-projects",
        projects: [
          {
            id: "a",
            root: "apps/a",
            match: ["apps/a/**"],
            inputs: ["shared/types.d.ts"],
            command: ["pnpm", "exec", "tsrs", "--noEmit", "-p", "apps/a/tsconfig.json"],
          },
        ],
      },
      globs: [],
    });
    mkdirSync(dirname(join(tmp, "superman.config.json")), { recursive: true });
    writeFileSync(join(tmp, "superman.config.json"), `${JSON.stringify(fullCfg, null, 2)}\n`);
    expect(loadConfig(tmp).errors).toEqual([]);
  });
});
