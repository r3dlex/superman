import { tmpdir } from "node:os";
import { describe, expect, test } from "vitest";
import { gitCommonDirectory } from "../src/git.ts";
import { responderHost } from "./support/execHost.ts";

describe("gitCommonDirectory", () => {
  test("returns trimmed resolved path on success and undefined on failure", async () => {
    const okHost = responderHost([[() => true, { status: 0, stdout: `${tmpdir()}\n`, stderr: "" }]]);
    const failHost = responderHost([[() => true, { status: 128, stdout: "", stderr: "not a git repo" }]]);
    expect(await gitCommonDirectory("/tmp", { host: okHost.host })).toBe(tmpdir());
    expect(await gitCommonDirectory("/tmp", { host: failHost.host })).toBeUndefined();
  });
});
