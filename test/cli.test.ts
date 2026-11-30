import { expect, test } from "vitest";
import { run } from "../src/cli.ts";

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
