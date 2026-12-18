import { join } from "node:path";
import { expect, test } from "vitest";
import { toolEnvironment } from "../src/toolEnv.ts";
import { inheritedEnvironment } from "./support/execHost.ts";

test("a reviewed tool gets node_modules/.bin first, no TSRS_FAST, and pnpm safety guards", () => {
  expect(toolEnvironment("/repo", { PATH: "/usr/bin", TSRS_FAST: "1", HOME: "/home/x" })).toEqual({
    PATH: "/repo/node_modules/.bin:/usr/bin",
    TSRS_FAST: undefined,
    HOME: "/home/x",
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "false",
    PNPM_CONFIG_IGNORE_SCRIPTS: "true",
    PNPM_CONFIG_IGNORE_PNPMFILE: "true",
    PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "false",
  });
  expect(toolEnvironment("/repo", { HOME: "/home/x" }).PATH).toBe("/repo/node_modules/.bin");
  expect(toolEnvironment("/repo", { PATH: "" }).PATH).toBe("/repo/node_modules/.bin");
});

test("toolEnvironment overrides conflicting caller-supplied PNPM_CONFIG_* values", () => {
  const result = toolEnvironment("/repo", {
    PATH: "/usr/bin",
    PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN: "install",
    PNPM_CONFIG_IGNORE_SCRIPTS: "false",
    PNPM_CONFIG_IGNORE_PNPMFILE: "false",
    PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS: "true",
  });
  expect(result.PNPM_CONFIG_VERIFY_DEPS_BEFORE_RUN).toBe("false");
  expect(result.PNPM_CONFIG_IGNORE_SCRIPTS).toBe("true");
  expect(result.PNPM_CONFIG_IGNORE_PNPMFILE).toBe("true");
  expect(result.PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS).toBe("false");
});

test("without an explicit environment a tool starts from the caller's", () => {
  expect(toolEnvironment("/repo", undefined).HOME).toBe(process.env.HOME);
});

test("the test host's inherited PATH rule is toolEnvironment's", () => {
  const root = join("/fixture", "repo");
  expect(inheritedEnvironment(root).PATH).toBe(toolEnvironment(root, process.env).PATH);
  expect(inheritedEnvironment(root).TSRS_FAST).toBe(process.env.TSRS_FAST);
});
