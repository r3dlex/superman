import { expect, test } from "vitest";
import { run } from "../src/cli.ts";
import type { ExecHost } from "../src/exec.ts";

test("--version prints the reviewed version and exits 0", async () => {
  expect(await run(["--version"])).toEqual({ code: 0, stdout: "superman 0.0.0\n", stderr: "" });
});

test.each<[readonly string[]]>([[[]], [["--version", "extra"]], [["no-such-command"]], [["--no-such-flag"]]])(
  "arguments %j print the usage and exit 2",
  async (args) => {
    expect(await run(args)).toEqual({
      code: 2,
      stdout: "",
      stderr: "usage: superman --version | doctor | pr open <ticket> [--draft] | init [--force] | gate pre-commit\n",
    });
  },
);

test("pr open without exactly one ticket prints the usage", async () => {
  const usage = "usage: superman --version | doctor | pr open <ticket> [--draft] | init [--force] | gate pre-commit\n";
  expect(await run(["pr", "open"])).toEqual({ code: 2, stdout: "", stderr: usage });
  expect(await run(["pr", "open", "03", "extra"])).toEqual({ code: 2, stdout: "", stderr: usage });
});

test("a pr subcommand other than open prints the usage", async () => {
  expect(await run(["pr", "close", "03"])).toEqual({
    code: 2,
    stdout: "",
    stderr: "usage: superman --version | doctor | pr open <ticket> [--draft] | init [--force] | gate pre-commit\n",
  });
});

test("a non-pr command with open as its second argument prints the usage", async () => {
  expect(await run(["review", "open", "03"])).toEqual({
    code: 2,
    stdout: "",
    stderr: "usage: superman --version | doctor | pr open <ticket> [--draft] | init [--force] | gate pre-commit\n",
  });
});

const USAGE = "usage: superman --version | doctor | pr open <ticket> [--draft] | init [--force] | gate pre-commit\n";

const notARepoHost: ExecHost = {
  Command: class {
    spawn() {
      return {
        pid: 1,
        stdout: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        }),
        stderr: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("fatal: not a git repository\n"));
            controller.close();
          },
        }),
        status: Promise.resolve({ code: 128, signal: null }),
        kill() {},
      };
    }
  } as unknown as ExecHost["Command"],
  kill() {},
  cwd: () => "/nonexistent",
};

test("gate pre-commit dispatches to the gate, not the usage fallthrough", async () => {
  expect(await run(["gate", "pre-commit"], { cwd: "/nonexistent", host: notARepoHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: "gate pre-commit: not a Git repository\n",
  });
});

test("hook pre-commit dispatches to the hook, not the usage fallthrough", async () => {
  expect(await run(["hook", "pre-commit"], { cwd: "/nonexistent", host: notARepoHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: "hook pre-commit: not a Git repository\n",
  });
});

test.each<[readonly string[]]>([
  [["gate"]],
  [["gate", "other"]],
  [["gate", "pre-commit", "extra"]],
  [["other", "pre-commit"]],
  [["hook"]],
  [["hook", "other"]],
])("arguments %j fall through to the usage", async (args) => {
  expect(await run(args, { cwd: "/nonexistent", host: notARepoHost })).toEqual({
    code: 2,
    stdout: "",
    stderr: USAGE,
  });
});
