// Direct unit tests for Polish 2 defensive ForgeGitHost behaviors in `src/mergeReady/pathPolicy.ts`:
// merge-base tree caching, missing-tree guards in readForgeBlob/handleLsTree,
// exact file===filterPath matching in handleDiff, and fail-closed unknown git subcommands.
import { describe, expect, test } from "vitest";
import { type ExecHost, exec } from "../src/exec.ts";
import type { ForgeContext } from "../src/forge.ts";
import { createForgeGitHost, type ForgeGitState } from "../src/mergeReady/pathPolicy.ts";

const B = "b".repeat(40);
const H = "a".repeat(40);
const MB = "1".repeat(40);

function fakeApiHost(handler: (args: string[]) => { code: number; stdout: string; stderr?: string }): ExecHost {
  const stream = (value: string) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        if (value) controller.enqueue(new TextEncoder().encode(value));
        controller.close();
      },
    });
  class FakeCommand {
    private readonly res: { code: number; stdout: string; stderr?: string };
    constructor(_program: string, options: { args: string[] }) {
      this.res = handler(options.args);
    }
    spawn() {
      return {
        pid: 1,
        stdout: stream(this.res.stdout),
        stderr: stream(this.res.stderr ?? ""),
        status: Promise.resolve({ code: this.res.code, signal: null }),
        kill() {},
      };
    }
  }
  return { Command: FakeCommand as unknown as ExecHost["Command"], kill() {}, cwd: () => "/fake" };
}

async function runGit(host: ExecHost, args: string[]): Promise<{ code: number; stdout: string }> {
  const res = await exec(["git", ...args], { cwd: "/fake", env: {} }, host);
  return { code: res.status ?? 1, stdout: res.stdout };
}

function makeState(host: ExecHost, changedFiles: string[] = ["src/app.ts", "docs/guide.md"]): ForgeGitState {
  const context: ForgeContext = {
    repo: "r3dlex/superman",
    cwd: "/fake",
    env: {},
    host,
  };
  return {
    context,
    changedFiles,
    renamedPaths: new Map(),
    trees: new Map([
      [B, new Map([["src/app.ts", { path: "src/app.ts", mode: "100644", type: "blob", sha: "2".repeat(40) }]])],
      [H, new Map([["src/app.ts", { path: "src/app.ts", mode: "100644", type: "blob", sha: "3".repeat(40) }]])],
    ]),
    blobs: new Map(),
  };
}

describe("ForgeGitHost defensive behaviors (Polish 2)", () => {
  test("caches fetched merge-base trees across repeated ls-tree and show calls", async () => {
    let treeFetches = 0;
    const host = fakeApiHost((args: string[]) => {
      const target = args.find((a: string) => a.startsWith("repos/")) ?? "";
      if (target.includes(`/git/trees/${MB}`)) {
        treeFetches += 1;
        return {
          code: 0,
          stdout: JSON.stringify({
            sha: MB,
            truncated: false,
            tree: [{ path: "src/app.ts", mode: "100644", type: "blob", sha: "4".repeat(40) }],
          }),
        };
      }
      if (target.includes("/contents/src/app.ts")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            type: "file",
            encoding: "base64",
            content: Buffer.from("export const mb = 1;\n", "utf8").toString("base64"),
          }),
        };
      }
      return { code: 1, stdout: "", stderr: "gh: HTTP 404\n" };
    });

    const state = makeState(host);
    const gitHost = createForgeGitHost(state);

    const ls1 = await runGit(gitHost, ["ls-tree", "-r", "-z", MB]);
    const ls2 = await runGit(gitHost, ["ls-tree", "-z", MB, "--", "src/app.ts"]);
    const show = await runGit(gitHost, ["show", `${MB}:src/app.ts`]);

    expect(ls1.code).toBe(0);
    expect(ls1.stdout).toContain("src/app.ts");
    expect(ls2.code).toBe(0);
    expect(ls2.stdout).toContain("src/app.ts");
    expect(show.code).toBe(0);
    expect(show.stdout).toBe("export const mb = 1;\n");
    expect(treeFetches).toBe(1);
    expect(state.trees.has(MB)).toBe(true);
    expect(state.fatalError).toBeUndefined();
  });

  test("guards missing/failed trees in readForgeBlob and handleLsTree without crashing", async () => {
    const failingHost = fakeApiHost(() => ({ code: 1, stdout: "", stderr: "gh: HTTP 500\n" }));
    const state1 = makeState(failingHost);
    const gitHost1 = createForgeGitHost(state1);
    expect((await runGit(gitHost1, ["ls-tree", "-z", MB, "--", "src/app.ts"])).code).toBe(1);
    expect(state1.fatalError).toBeInstanceOf(Error);

    const state2 = makeState(failingHost);
    const gitHost2 = createForgeGitHost(state2);
    expect((await runGit(gitHost2, ["show", `${MB}:src/app.ts`])).code).toBe(1);
    expect(state2.fatalError).toBeInstanceOf(Error);
  });

  test("matches exact file === filterPath in handleDiff and fails closed on unknown git subcommands", async () => {
    const host = fakeApiHost(() => ({ code: 1, stdout: "", stderr: "gh: HTTP 404\n" }));
    const state = makeState(host, ["src/app.ts", "src/app.ts.bak", "docs/guide.md"]);
    const gitHost = createForgeGitHost(state);

    const exactMatch = await runGit(gitHost, ["diff", "--name-only", B, H, "--", "src/app.ts"]);
    expect(exactMatch.code).toBe(0);
    expect(exactMatch.stdout).toBe("src/app.ts");

    const dirMatch = await runGit(gitHost, ["diff", "--name-only", B, H, "--", "docs"]);
    expect(dirMatch.code).toBe(0);
    expect(dirMatch.stdout).toBe("docs/guide.md");

    const unknownSub = await runGit(gitHost, ["status"]);
    expect(unknownSub.code).toBe(1);
    expect(state.fatalError).toBeInstanceOf(Error);
    expect((state.fatalError as Error).message).toContain("unsupported forge git subcommand status");
  });

  test("answers diff --name-status -z -M from forge rename pairs and fails closed on unknown diff forms", async () => {
    const host = fakeApiHost(() => ({ code: 1, stdout: "", stderr: "gh: HTTP 404\n" }));
    const state = makeState(host, ["src/new.ts", "src/old.ts", "test/old.test.ts", "test/new.test.ts"]);
    state.renamedPaths = new Map([
      ["test/old.test.ts", "test/new.test.ts"],
      ["src/old.ts", "src/new.ts"],
    ]);
    const gitHost = createForgeGitHost(state);

    const nameStatus = await runGit(gitHost, ["diff", "--name-status", "-z", "-M", `${B}...${H}`]);
    expect(nameStatus.code).toBe(0);
    expect(nameStatus.stdout).toBe("R100\0src/old.ts\0src/new.ts\0R100\0test/old.test.ts\0test/new.test.ts\0");

    for (const badArgs of [
      ["diff", "--stat", `${B}...${H}`],
      ["diff", "--stat", `${B}...${H}`, "--", "src/app.ts"],
      ["diff", "--bogus", "--name-only", B, H, "--", "src/app.ts"],
      ["diff", "--name-only", "--stat", `${B}...${H}`],
      ["diff", "--name-only", "-z", "--no-renames", B],
      ["diff", "--name-only", "-z", "--no-renames", `${B}...${H}...${B}`],
      ["diff", "--name-only", "-x", "--no-renames", `${B}...${H}`],
      ["diff", "--name-only", "-z", "-x", `${B}...${H}`],
      ["diff", "--name-only", "-x", "--no-renames", "--no-ext-diff", `${B}...${H}`, "--", "src/app.ts"],
      ["diff", "--name-only", "-z", "-x", "--no-ext-diff", `${B}...${H}`, "--", "src/app.ts"],
      ["diff", "--name-only", "-z", "--no-renames", "-x", `${B}...${H}`, "--", "src/app.ts"],
      ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", B, "--", "src/app.ts"],
      ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", `${B}...${H}`, "-x", "src/app.ts"],
      ["diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", `${B}...${H}`, "--", "../x"],
      ["diff", "--name-only", "bad", H, "--", "src/app.ts"],
      ["diff", "--name-only", B, "bad", "--", "src/app.ts"],
      ["diff", "--name-only", B, H, "-x", "src/app.ts"],
      ["diff", "--name-only", B, H, "--", "../x"],
      ["diff", "--name-only", B, H, "--", "src/app.ts", "extra"],
      ["diff", "-U0", `${B}...${H}`],
      ["diff", "-U0", "--", "src/app.ts"],
      ["diff", "-U0", "--stat", `${B}...${H}`, "--", "src/app.ts"],
      ["diff", "-U0", "--no-renames", "--no-ext-diff", "--stat", `${B}...${H}`, "--", "src/app.ts"],
      ["diff", "-U0", `bad...${H}`, "--", "src/app.ts"],
      ["diff", "-U0", `${B}...bad`, "--", "src/app.ts"],
      ["diff", "-U0", `${B}...${H}...${B}`, "--", "src/app.ts"],
      ["diff", "-U0", `${B}...${H}`, "-x", "src/app.ts"],
      ["diff", "-U0", `${B}...${H}`, "--", "../x"],
      ["diff", "--stat", "-U0", `${B}...${H}`, "--", "src/app.ts"],
      ["diff", "--name-status", `${B}...${H}`],
      ["diff", "--name-status", "-z", "-M", `${B}...${H}`, "extra"],
      ["diff", "-z", "--name-status", "-M", `${B}...${H}`],
      ["diff", "--name-status", "-x", "-M", `${B}...${H}`],
      ["diff", "--name-status", "-M", "-z", `${B}...${H}`],
      ["diff", "--name-status", "-z", "-x", `${B}...${H}`],
      ["diff", "--name-status", "-z", "-M", B],
      ["diff", "--name-status", "-z", "-M", `${B}...${H}...${B}`],
      ["diff", "--name-status", "-z", "-M", `bad...${H}`],
    ]) {
      const badState = makeState(host);
      const badHost = createForgeGitHost(badState);
      const failed = await runGit(badHost, badArgs);
      expect(failed.code, badArgs.join(" ")).toBe(1);
      expect(failed.stdout).toBe("");
      expect(badState.fatalError).toBeInstanceOf(Error);
      expect((badState.fatalError as Error).message).toContain("unsupported forge git diff");
    }

    const keptState = makeState(host);
    const prior = new Error("first failure");
    keptState.fatalError = prior;
    await runGit(createForgeGitHost(keptState), ["diff", "--stat", `${B}...${H}`]);
    expect(keptState.fatalError).toBe(prior);
  });

  test("builds unified diff cleanly when file is absent on base (before === undefined)", async () => {
    const host = fakeApiHost((args: string[]) => {
      const target = args.find((a: string) => a.startsWith("repos/")) ?? "";
      if (target.includes("/contents/src/added.ts")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            type: "file",
            encoding: "base64",
            content: Buffer.from("export const added = 1;\n", "utf8").toString("base64"),
          }),
        };
      }
      return { code: 1, stdout: "", stderr: "gh: HTTP 404\n" };
    });
    const state = makeState(host, ["src/added.ts"]);
    state.trees
      .get(H)
      ?.set("src/added.ts", { path: "src/added.ts", mode: "100644", type: "blob", sha: "5".repeat(40) });
    const gitHost = createForgeGitHost(state);

    const diff = await runGit(gitHost, ["diff", "-U0", `${B}...${H}`, "--", "src/added.ts"]);
    expect(diff.code).toBe(0);
    expect(diff.stdout).toBe("+export const added = 1;");
    expect(state.fatalError).toBeUndefined();

    const longUnified = await runGit(gitHost, ["diff", "--unified=0", `${B}...${H}`, "--", "src/added.ts"]);
    expect(longUnified.code).toBe(0);
    expect(longUnified.stdout).toBe("+export const added = 1;");
    expect(state.fatalError).toBeUndefined();

    const noRenames = await runGit(gitHost, ["diff", "-U0", "--no-renames", `${B}...${H}`, "--", "src/added.ts"]);
    expect(noRenames.code).toBe(0);
    expect(noRenames.stdout).toBe("+export const added = 1;");
    expect(state.fatalError).toBeUndefined();

    const noExtDiff = await runGit(gitHost, ["diff", "-U0", "--no-ext-diff", `${B}...${H}`, "--", "src/added.ts"]);
    expect(noExtDiff.code).toBe(0);
    expect(noExtDiff.stdout).toBe("+export const added = 1;");
    expect(state.fatalError).toBeUndefined();
  });

  test("builds unified diff cleanly when file is absent on head (after === undefined)", async () => {
    const host = fakeApiHost((args: string[]) => {
      const target = args.find((a: string) => a.startsWith("repos/")) ?? "";
      if (target.includes("/contents/src/deleted.ts")) {
        return {
          code: 0,
          stdout: JSON.stringify({
            type: "file",
            encoding: "base64",
            content: Buffer.from("export const deleted = 1;\n", "utf8").toString("base64"),
          }),
        };
      }
      return { code: 1, stdout: "", stderr: "gh: HTTP 404\n" };
    });
    const state = makeState(host, ["src/deleted.ts"]);
    state.trees
      .get(B)
      ?.set("src/deleted.ts", { path: "src/deleted.ts", mode: "100644", type: "blob", sha: "6".repeat(40) });
    const gitHost = createForgeGitHost(state);

    const diff = await runGit(gitHost, ["diff", "-U0", `${B}...${H}`, "--", "src/deleted.ts"]);
    expect(diff.code).toBe(0);
    expect(diff.stdout).toBe("-export const deleted = 1;");
    expect(state.fatalError).toBeUndefined();
  });
});
