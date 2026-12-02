import { join } from "node:path";
import { expect, test } from "vitest";
import { toolEnvironment } from "../src/toolEnv.ts";
import { inheritedEnvironment } from "./support/execHost.ts";

test("a reviewed tool gets node_modules/.bin first and no TSRS_FAST", () => {
  expect(toolEnvironment("/repo", { PATH: "/usr/bin", TSRS_FAST: "1", HOME: "/home/x" })).toEqual({
    PATH: "/repo/node_modules/.bin:/usr/bin",
    TSRS_FAST: undefined,
    HOME: "/home/x",
  });
  expect(toolEnvironment("/repo", { HOME: "/home/x" }).PATH).toBe("/repo/node_modules/.bin");
  expect(toolEnvironment("/repo", { PATH: "" }).PATH).toBe("/repo/node_modules/.bin");
});

test("without an explicit environment a tool starts from the caller's", () => {
  expect(toolEnvironment("/repo", undefined).HOME).toBe(process.env.HOME);
});

test("the test host's inherited PATH rule is toolEnvironment's", () => {
  const root = join("/fixture", "repo");
  expect(inheritedEnvironment(root).PATH).toBe(toolEnvironment(root, process.env).PATH);
  expect(inheritedEnvironment(root).TSRS_FAST).toBe(process.env.TSRS_FAST);
});
