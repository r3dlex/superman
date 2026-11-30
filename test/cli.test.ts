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
      stderr: "usage: superman --version | doctor | pr open <ticket> [--draft]\n",
    });
  },
);
