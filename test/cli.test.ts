import { expect, test } from "vitest";
import { run } from "../src/cli.ts";

test("--version prints the reviewed version and exits 0", () => {
  expect(run(["--version"])).toEqual({ code: 0, stdout: "superman 0.0.0\n", stderr: "" });
});

test("any other arguments print the usage and exit 2", () => {
  for (const args of [[], ["--version", "extra"], ["no-such-command"], ["--no-such-flag"]]) {
    expect(run(args)).toEqual({ code: 2, stdout: "", stderr: "usage: superman --version\n" });
  }
});
